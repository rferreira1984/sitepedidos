    require('dotenv').config();
    const fs = require('fs');
    const express = require('express');
    const cors = require('cors');
    const path = require('path');
    const crypto = require('crypto');
    const { Pool } = require('pg');
    const bcrypt = require('bcrypt');
    const jwt = require('jsonwebtoken');
    const app = express();
    const PORT = process.env.PORT || 80;
    const JWT_SECRET = process.env.JWT_SECRET || 'salgadoscia_secret_key_2026';
    const SITE_URL = process.env.SITE_URL || 'http://localhost:3001';
    const WEBHOOK_CONFIRMACAO = process.env.WEBHOOK_CONFIRMACAO || 'https://n8n-salgadoscia-n8n.hjs9cn.easypanel.host/webhook/27084bb2-983f-45b7-8a91-f3627a1704b7';
    const WEBHOOK_VERIFICACAO = process.env.WEBHOOK_VERIFICACAO || 'https://n8n-salgadoscia-n8n.hjs9cn.easypanel.host/webhook/9764c692-0c00-4308-b490-6807e2816662';
    const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || 'AIzaSyDcy5vIhEOUAeVLBZ9S8pmv8zeOz6NQ8-A';
    const LOJA_ORIGEM = '-24.965348589309297,-53.51220562301614';
    //const TAXA_BASE_ENTREGA = parseFloat(process.env.TAXA_BASE_ENTREGA || '0');
   // const TAXA_POR_KM = parseFloat(process.env.TAXA_POR_KM || '3');
    //const FRETE_GRATIS_ACIMA = parseFloat(process.env.FRETE_GRATIS_ACIMA || '0');
    const PICSUR_URL = process.env.PICSUR_URL || 'https://site-picsur.hjs9cn.easypanel.host';
    const PICSUR_API_KEY = process.env.PICSUR_API_KEY || 'IZh8ytuqAmEIK34SQlsaBFtVdvjBR47F';
    const WEBHOOK_PIX = process.env.WEBHOOK_PIX || 'https://n8n-salgadoscia-n8n.hjs9cn.easypanel.host/webhook/f141aed9-c772-4bce-87ab-43f4c80173dc';
    const PIX_CHAVE = process.env.PIX_CHAVE || '00368540006';
    const PIX_NOME = process.env.PIX_NOME || 'RENATO LUIS FERREIRA';
    const PIX_CIDADE = process.env.PIX_CIDADE || 'CASCAVEL';
    const MIN_PEDIDO_ENTREGA = parseFloat(process.env.MIN_PEDIDO_ENTREGA || '70');
    const MIN_PEDIDO_RETIRADA = parseFloat(process.env.MIN_PEDIDO_RETIRADA || '0');



    // ===== ORIGEM DO PEDIDO (Cliente ou Atendente) =====
// A origem nunca vem de um campo solto do body: só é "Atendente" quando
// o cliente envia a autorização assinada devolvida por /autorizar-atendente.
const ORIGENS_VALIDAS = ['Cliente', 'Atendente'];

function origemDoPedido(req) {
    const autorizacao = (req.body || {}).autorizacao_atendente;
    if (!autorizacao) return 'Cliente';

    try {
        const dados = jwt.verify(String(autorizacao), JWT_SECRET);
        if (dados && dados.tipo === 'atendente') return 'Atendente';
    } catch (err) {
        console.warn('[pedidos] Autorização de atendente inválida ou expirada:', err.message);
    }

    return 'Cliente';
}
    // ===== CÓDIGO DE CONFIRMAÇÃO DA LOJA (atendente) =====
const CODIGO_ADMIN_PEDIDO = String(process.env.CODIGO_ADMIN_PEDIDO || '').trim();

if (!CODIGO_ADMIN_PEDIDO) {
    console.warn('[confirmacao] CODIGO_ADMIN_PEDIDO não definido — confirmação pelo atendente desativada.');
} else if (CODIGO_ADMIN_PEDIDO.length !== 4) {
    console.warn('[confirmacao] CODIGO_ADMIN_PEDIDO deve ter exatamente 4 dígitos.');
}

// ===== CONTROLE DE TENTATIVAS (protege contra força bruta) =====
const TENTATIVAS_CODIGO = new Map();
const MAX_TENTATIVAS_CODIGO = 5;
const JANELA_TENTATIVAS_MS = 10 * 60 * 1000;

function chaveTentativas(req, telefone) {
    const ip = (req.headers['x-forwarded-for'] || req.ip || '')
        .toString().split(',')[0].trim();
    return ip + '|' + telefone;
}

function tentativasExcedidas(chave) {
    const reg = TENTATIVAS_CODIGO.get(chave);
    if (!reg) return false;
    if (Date.now() - reg.inicio > JANELA_TENTATIVAS_MS) {
        TENTATIVAS_CODIGO.delete(chave);
        return false;
    }
    return reg.total >= MAX_TENTATIVAS_CODIGO;
}

function registrarTentativa(chave) {
    const agora = Date.now();
    let reg = TENTATIVAS_CODIGO.get(chave);
    if (!reg || agora - reg.inicio > JANELA_TENTATIVAS_MS) {
        reg = { inicio: agora, total: 0 };
        TENTATIVAS_CODIGO.set(chave, reg);
    }
    reg.total += 1;
}

function limparTentativasAntigas() {
    const agora = Date.now();
    for (const [chave, reg] of TENTATIVAS_CODIGO) {
        if (agora - reg.inicio > JANELA_TENTATIVAS_MS) TENTATIVAS_CODIGO.delete(chave);
    }
}
const timerLimpeza = setInterval(limparTentativasAntigas, 5 * 60 * 1000);
if (timerLimpeza.unref) timerLimpeza.unref();

function codigosIguais(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}
    // ===== TABELA DE FRETE POR DISTÂNCIA =====
// Faixas de 1 a 10 km (valor fechado) e acima de 10 km (valor por km)
const TABELA_FRETE = [
    { ate: 1,  valor: 6.00 },
    { ate: 2,  valor: 7.00 },
    { ate: 3,  valor: 10.00 },
    { ate: 4,  valor: 12.00 },
    { ate: 5,  valor: 15.00 },
    { ate: 6,  valor: 16.00 },
    { ate: 7,  valor: 17.00 },
    { ate: 8,  valor: 18.00 },
    { ate: 9,  valor: 20.00 },
    { ate: 10, valor: 22.00 }
];
const FRETE_ACIMA_10_POR_KM = 2.22;
const FRETE_GRATIS_ACIMA = parseFloat(process.env.FRETE_GRATIS_ACIMA || '0');


    class Pix {
  constructor(pixKey, description, merchantName, merchantCity, txid, amount) {
    this.pixKey = pixKey;
    this.description = description;
    this.merchantName = merchantName;
    this.merchantCity = merchantCity;
    this.txid = txid;
    this.amount = amount.toFixed(2);
    this.ID_PAYLOAD_FORMAT_INDICATOR = "00";
    this.ID_MERCHANT_ACCOUNT_INFORMATION = "26";
    this.ID_MERCHANT_ACCOUNT_INFORMATION_GUI = "00";
    this.ID_MERCHANT_ACCOUNT_INFORMATION_KEY = "01";
    this.ID_MERCHANT_ACCOUNT_INFORMATION_DESCRIPTION = "02";
    this.ID_MERCHANT_CATEGORY_CODE = "52";
    this.ID_TRANSACTION_CURRENCY = "53";
    this.ID_TRANSACTION_AMOUNT = "54";
    this.ID_COUNTRY_CODE = "58";
    this.ID_MERCHANT_NAME = "59";
    this.ID_MERCHANT_CITY = "60";
    this.ID_ADDITIONAL_DATA_FIELD_TEMPLATE = "62";
    this.ID_ADDITIONAL_DATA_FIELD_TEMPLATE_TXID = "05";
    this.ID_CRC16 = "63";
  }
  _getValue(id, value) {
    const size = String(value.length).padStart(2, "0");
    return id + size + value;
  }
  _getMechantAccountInfo() {
    const gui = this._getValue(
      this.ID_MERCHANT_ACCOUNT_INFORMATION_GUI,
      "br.gov.bcb.pix"
    );
    const key = this._getValue(
      this.ID_MERCHANT_ACCOUNT_INFORMATION_KEY,
      this.pixKey
    );
    const description = this._getValue(
      this.ID_MERCHANT_ACCOUNT_INFORMATION_DESCRIPTION,
      this.description
    );
    return this._getValue(
      this.ID_MERCHANT_ACCOUNT_INFORMATION,
      gui + key + description
    );
  }
  _getAdditionalDataFieldTemplate() {
    const txid = this._getValue(
      this.ID_ADDITIONAL_DATA_FIELD_TEMPLATE_TXID,
      this.txid
    );
    return this._getValue(this.ID_ADDITIONAL_DATA_FIELD_TEMPLATE, txid);
  }
  getPayload() {
    const payload =
      this._getValue(this.ID_PAYLOAD_FORMAT_INDICATOR, "01") +
      this._getMechantAccountInfo() +
      this._getValue(this.ID_MERCHANT_CATEGORY_CODE, "0000") +
      this._getValue(this.ID_TRANSACTION_CURRENCY, "986") +
      this._getValue(this.ID_TRANSACTION_AMOUNT, this.amount) +
      this._getValue(this.ID_COUNTRY_CODE, "BR") +
      this._getValue(this.ID_MERCHANT_NAME, this.merchantName) +
      this._getValue(this.ID_MERCHANT_CITY, this.merchantCity) +
      this._getAdditionalDataFieldTemplate();
    return payload + this._getCRC16(payload);
  }
  _getCRC16(payload) {
    function ord(str) {
      return str.charCodeAt(0);
    }
    function dechex(number) {
      if (number < 0) {
        number = 0xffffffff + number + 1;
      }
      return parseInt(number, 10).toString(16);
    }
    //ADICIONA DADOS GERAIS NO PAYLOAD
    payload = payload + this.ID_CRC16 + "04";
    //DADOS DEFINIDOS PELO BACEN
    let polinomio = 0x1021;
    let resultado = 0xffff;
    let length;
    //CHECKSUM
    if ((length = payload.length) > 0) {
      for (let offset = 0; offset < length; offset++) {
        resultado ^= ord(payload[offset]) << 8;
        for (let bitwise = 0; bitwise < 8; bitwise++) {
          if ((resultado <<= 1) & 0x10000) resultado ^= polinomio;
          resultado &= 0xffff;
        }
      }
    }
    //RETORNA CÓDIGO CRC16 DE 4 CARACTERES
    return this.ID_CRC16 + "04" + dechex(resultado).toUpperCase();
  }
}
    app.use(cors());
    app.use(express.json({ limit: '10mb' }));
    app.use(express.static(path.join(__dirname, 'public')));
    const pool = new Pool({
        host: process.env.DB_HOST || '',
        port: parseInt(process.env.DB_PORT || ''),
        user: process.env.DB_USER || '',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || '',
    });
    async function testConnection() {
        try {
            const res = await pool.query('SELECT NOW()');
            console.log('Conectado ao PostgreSQL em', res.rows[0].now);
            return true;
        } catch (err) {
            console.error('Erro ao conectar no PostgreSQL:', err.message);
            return false;
        }
    }
    function authMiddleware(req, res, next) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ success: false, message: 'Token não fornecido' });
        const token = authHeader.split(' ')[1];
        try {
            req.usuario = jwt.verify(token, JWT_SECRET);
            next();
        } catch (err) {
            return res.status(401).json({ success: false, message: 'Token inválido ou expirado' });
        }
    }

   // ===== REGRAS DE HORÁRIOS (backend) =====
const REGRAS_HORARIOS = {
    pedidoMesmoDiaLimite: '16:00',
    antecedenciaItensMin: 1,
    proximoDiaAntes16: '08:00',
    proximoDiaDepois16: '10:00',
    retirada: {
        segSexta: { inicio: '07:00', fim: '19:00' },
        sabado:   { inicio: '07:00', fim: '19:00' },
        domingoFeriado: { inicio: '08:30', fim: '14:30' }
    },
    entrega: {
        segSexta: { inicio: '08:30', fim: '18:00' },
        sabado:   { inicio: '08:30', fim: '16:00' },
        domingoFeriado: { inicio: '08:30', fim: '14:30' }
    }
};

// ===== FÉRIAS COLETIVAS (idêntico ao index.html) =====
const FERIAS_INICIO = '2026-12-19';
const FERIAS_FIM    = '2027-01-03';
const FERIAS_RETORNO = '2027-01-04';

const FERIADOS_FIXOS = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '12-25'];

function ehFeriado(dataStr) {
    const mmdd = String(dataStr).substring(5, 10);
    return FERIADOS_FIXOS.includes(mmdd);
}
function diaSemana(dataStr) {
    const d = new Date(String(dataStr) + 'T12:00:00');
    return d.getDay();
}
function hojeLocalStr() {
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric', month: '2-digit', day: '2-digit'
    });
    return fmt.format(new Date());
}
function somarDias(dataStr, dias) {
    const d = new Date(String(dataStr) + 'T12:00:00');
    d.setDate(d.getDate() + dias);
    return d.toISOString().substring(0, 10);
}
function hhmmParaMin(txt) {
    const p = String(txt || '0:0').split(':');
    return (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0);
}
function nomeDiaSemana(dia) {
    return ['Domingo','Segunda-feira','Terça-feira','Quarta-feira',
            'Quinta-feira','Sexta-feira','Sábado'][dia];
}

function estaEmFerias(dataStr) {
    if (!dataStr) return false;
    return dataStr >= FERIAS_INICIO && dataStr <= FERIAS_FIM;
}

// ===== DETECÇÃO DE KIT FESTA / FESTA NA CAIXA =====
const RX_KIT_FESTA = /kit\s*festa|festa\s*na\s*caixa/i;

async function pedidoTemKitFesta(itens) {
    if (!Array.isArray(itens) || itens.length === 0) return false;

    // 1) pelo texto do item enviado pelo front
    const porTexto = itens.some(i => RX_KIT_FESTA.test(
        [i.nome, i.label, i.descricao].filter(Boolean).join(' ')
    ));
    if (porTexto) return true;

    // 2) pela categoria do produto no banco (cobre nome fora do padrão)
    const ids = itens
        .map(i => parseInt(i.product_id))
        .filter(n => !isNaN(n));
    if (ids.length === 0) return false;

    try {
        const r = await pool.query(
            `SELECT 1
               FROM s_products p
               JOIN s_categories c ON c.id = p.category_id
              WHERE p.id = ANY($1::int[])
                AND (p.category_id = 7
                     OR c.name ILIKE '%kit%'
                     OR c.name ILIKE '%festa na caixa%')
              LIMIT 1`,
            [ids]
        );
        return r.rows.length > 0;
    } catch (e) {
        return false;
    }
}

// ===== JANELA DE ENTREGA / RETIRADA =====
function janelaHorario(tipoLogistica, dataStr) {
    const dia = diaSemana(dataStr);
    const feriado = ehFeriado(dataStr);
    const regras = String(tipoLogistica).toLowerCase().includes('retirada')
        ? REGRAS_HORARIOS.retirada
        : REGRAS_HORARIOS.entrega;
    if (feriado || dia === 0) return regras.domingoFeriado;
    if (dia === 6) return regras.sabado;
    return regras.segSexta;
}

function validarJanela(tipoLogistica, dataStr, horaStr) {
    const janela = janelaHorario(tipoLogistica, dataStr);
    const horaMin = hhmmParaMin(horaStr);
    if (horaMin < hhmmParaMin(janela.inicio) || horaMin > hhmmParaMin(janela.fim)) {
        const tipo = String(tipoLogistica).toLowerCase().includes('retirada')
            ? 'retirada' : 'entrega';
        return {
            ok: false,
            msg: 'Horário de ' + tipo + ' fora da janela permitida (' +
                 janela.inicio + ' às ' + janela.fim + ').'
        };
    }
    return { ok: true };
}

// ===== REGRAS DO KIT FESTA / FESTA NA CAIXA =====
// Semana considerada: segunda a domingo
function validarRegrasKitFesta(dataStr, horaStr, tipoLogistica) {
    const LIMITE_16 = 16 * 60;
    const agora = new Date();
    const hojeStr = hojeLocalStr();
    const amanhaStr = somarDias(hojeStr, 1);
    const horaAtualMin = agora.getHours() * 60 + agora.getMinutes();

    const dowHoje = diaSemana(hojeStr);
    const segundaAtual = somarDias(hojeStr, -((dowHoje + 6) % 7));
    const sextaAtual = somarDias(segundaAtual, 4);
    const sabadoAtual = somarDias(segundaAtual, 5);
    const domingoAtual = somarDias(segundaAtual, 6);

    // (1) Fim de semana DESTA semana → pedido até sexta às 16h
    if (dataStr === sabadoAtual || dataStr === domingoAtual) {
        const prazoOk = (hojeStr < sextaAtual) ||
                        (hojeStr === sextaAtual && horaAtualMin <= LIMITE_16);
        if (!prazoOk) {
            return {
                ok: false,
                msg: 'Para o fim de semana desta semana, o pedido de Kit Festa / Festa na Caixa deve ser feito até sexta-feira às 16h. Escolha uma data a partir da próxima semana.'
            };
        }
        return validarJanela(tipoLogistica, dataStr, horaStr);
    }

    // (2) Mesmo dia → pedido até às 16h
    if (dataStr === hojeStr) {
        if (horaAtualMin > LIMITE_16) {
            return {
                ok: false,
                msg: 'Para o mesmo dia, o pedido de Kit Festa / Festa na Caixa deve ser feito até às 16h. Escolha outra data.'
            };
        }
        return validarJanela(tipoLogistica, dataStr, horaStr);
    }

    // (3) Dia seguinte → 08h (pedido até 16h) ou 10h (pedido após 16h)
    if (dataStr === amanhaStr) {
        const inicioTxt = (horaAtualMin < LIMITE_16) ? '08:00' : '10:00';
        if (hhmmParaMin(horaStr) < hhmmParaMin(inicioTxt)) {
            return {
                ok: false,
                msg: 'Para entrega no dia seguinte, o horário mínimo é ' + inicioTxt + '. Escolha um horário mais tarde.'
            };
        }
        return validarJanela(tipoLogistica, dataStr, horaStr);
    }

    // (4) Demais dias, incluindo fins de semana futuros → qualquer horário de pedido
    return validarJanela(tipoLogistica, dataStr, horaStr);
}

// ===== VALIDAÇÃO PRINCIPAL =====
async function validarRegrasPedido(dataEntrega, horaEntrega, tipoLogistica, itens) {
    if (!dataEntrega || !horaEntrega) {
        return { ok: false, msg: 'Data e horário são obrigatórios' };
    }

    const agora = new Date();
    const dataPedido = new Date(dataEntrega + 'T' + horaEntrega + ':00');
    if (dataPedido < agora) {
        return { ok: false, msg: 'A data/horário escolhida já passou.' };
    }

    // Férias coletivas — bloqueia nos dois canais
    if (estaEmFerias(dataEntrega)) {
        return {
            ok: false,
            msg: 'Não há entregas nem retiradas entre ' +
                 FERIAS_INICIO.split('-').reverse().join('/') + ' e ' +
                 FERIAS_FIM.split('-').reverse().join('/') +
                 ' (férias coletivas). Escolha uma data a partir de ' +
                 FERIAS_RETORNO.split('-').reverse().join('/') + '.'
        };
    }

    // Kit Festa / Festa na Caixa → regras próprias
    if (await pedidoTemKitFesta(itens)) {
        return validarRegrasKitFesta(dataEntrega, horaEntrega, tipoLogistica);
    }

    // Demais itens → apenas mesmo dia (16h + 1h) e janela do dia
    const hojeStr = hojeLocalStr();
    const horaAtualMin = agora.getHours() * 60 + agora.getMinutes();
    const limite16Min = 16 * 60;

    if (dataEntrega === hojeStr) {
        if (horaAtualMin > limite16Min) {
            return { ok: false, msg: 'Pedidos para hoje devem ser feitos até às 16h00. Escolha outra data.' };
        }
        const minAntecedencia = REGRAS_HORARIOS.antecedenciaItensMin * 60;
        if (hhmmParaMin(horaEntrega) - horaAtualMin < minAntecedencia) {
            return {
                ok: false,
                msg: 'Para pedidos no mesmo dia, o itens (1h) exige antecedência mínima. Escolha um horário mais tarde ou outra data.'
            };
        }
    }

    return validarJanela(tipoLogistica, dataEntrega, horaEntrega);
}
    // ===== PASTA DE UPLOADS (imagens de decoração) =====
    const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
    if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    // ===== UPLOAD DE IMAGEM (decoração do kit) =====
    app.post('/api/upload', async (req, res) => {
    try {
        const { base64, filename } = req.body;
        if (!base64) return res.status(400).json({ success: false, message: 'Imagem obrigatória' });
        const data = base64.replace(/^data:image\/\w+;base64,/, '');
        const ext = (filename && filename.includes('.')) ? filename.split('.').pop().toLowerCase() : 'png';
        const safeExt = ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) ? ext : 'png';
        const buf = Buffer.from(data, 'base64');

        const form = new FormData();
        // O PICSUR espera o campo como "image" (conforme config do ShareX)
        form.append('image', new Blob([buf], { type: 'image/' + safeExt }), 'decoracao_' + Date.now() + '.' + safeExt);

        const resp = await fetch(PICSUR_URL + '/api/image/upload', {
            method: 'POST',
            // Cabeçalho correto do PICSUR legado
            headers: { 'Authorization': 'Api-Key ' + PICSUR_API_KEY },
            body: form
        });
        const json = await resp.json();
        if (!resp.ok || !json.data || !json.data.id) {
            return res.status(500).json({ success: false, message: 'Erro no PICSUR: ' + (json.data && json.data.message || resp.status) });
        }
        // Monta a URL final igual ao ShareX: /i/{id}.png
        const urlFinal = PICSUR_URL + '/i/' + json.data.id + '.' + safeExt;
        res.json({ success: true, url: urlFinal, delete_key: json.data.delete_key || null });
    } catch (err) {
        console.error('Erro ao enviar imagem:', err);
        res.status(500).json({ success: false, message: 'Erro ao enviar imagem' });
    }
});
    // ==================== SABORES POR TIPO DE CENTO (com id) ====================
    app.get('/api/sabores-cento', async (req, res) => {
        try {
            const result = await pool.query(
                `SELECT c.name AS categoria, p.id AS product_id, p.name AS sabor
                FROM s_products p
                JOIN s_categories c ON c.id = p.category_id
                WHERE p.is_active = true
                AND (c.name ILIKE '%salgado%' OR c.name ILIKE '%doce%')
                ORDER BY c.display_order, p.name`
            );
            const grupos = {};
            result.rows.forEach(r => {
                if (!grupos[r.categoria]) grupos[r.categoria] = [];
                // devolve { id, name } para registrar a composição no banco
                grupos[r.categoria].push({ id: parseInt(r.product_id), name: r.sabor });
            });
            res.json({ success: true, data: grupos });
        } catch (err) {
            console.error('Erro ao buscar sabores de cento:', err);
            res.status(500).json({ success: false, message: 'Erro ao buscar sabores de cento' });
        }
    });
    // ==================== SABORES PARA CENTO DE SALGADOS ====================
    app.get('/api/sabores-salgados', async (req, res) => {
        try {
            const result = await pool.query(
                `SELECT DISTINCT p.name FROM s_products p
                JOIN s_categories c ON c.id = p.category_id
                WHERE p.is_active = true
                AND (c.slug IN ('salgados-fritos', 'salgados-assados-tradicionais', 'salgados-assados-especiais')
                        OR c.name ILIKE '%salgado%')
                ORDER BY p.name`
            );
            res.json({ success: true, data: result.rows.map(r => r.name) });
        } catch (err) {
            console.error('Erro ao buscar sabores:', err);
            res.status(500).json({ success: false, message: 'Erro ao buscar sabores' });
        }
    });
    // ==================== SABORES PARA KITS (com id, preço/kg e bolo_kit) ====================
    app.get('/api/sabores', async (req, res) => {
        try {
            async function buscarProdutosComPreco(catFiltro) {
                const cats = await pool.query(
                    'SELECT id, name FROM s_categories WHERE ' + catFiltro + ' ORDER BY display_order'
                );
                if (cats.rows.length === 0) return [];
                const out = [];
                for (const c of cats.rows) {
                    const prods = await pool.query(
                        'SELECT id, name FROM s_products WHERE category_id = $1 AND is_active = true ORDER BY name',
                        [c.id]
                    );
                    for (const p of prods.rows) {
                        const prices = await pool.query(
                            'SELECT price FROM s_product_prices WHERE product_id = $1 AND is_active = true',
                            [p.id]
                        );
                        if (prices.rows.length === 0) continue;
                        const maxPrice = Math.max(...prices.rows.map(r => parseFloat(r.price)));
                        // id incluído para permitir registrar a composição do kit
                        out.push({ id: p.id, name: p.name, price: maxPrice });
                    }
                }
                return out;
            }
            const bolosRes = await pool.query(
                `SELECT DISTINCT p.id, p.name
                FROM s_products p
                JOIN s_categories c ON c.id = p.category_id
                JOIN s_product_prices sp ON sp.product_id = p.id AND sp.is_active = true AND sp.bolo_kit = true
                WHERE p.is_active = true
                AND c.name ILIKE '%bolo%' AND c.name NOT ILIKE '%kit%'
                ORDER BY p.name`
            );
            const bolos = [];
            for (const b of bolosRes.rows) {
                const prices = await pool.query(
                    'SELECT price FROM s_product_prices WHERE product_id = $1 AND is_active = true AND bolo_kit = true',
                    [b.id]
                );
                if (prices.rows.length === 0) continue;
                const maxPrice = Math.max(...prices.rows.map(r => parseFloat(r.price)));
                bolos.push({ id: b.id, name: b.name, price: maxPrice });
            }
            let salgados = await buscarProdutosComPreco(`name ILIKE '%salgado%' AND name ILIKE '%frito%'`);
            if (salgados.length === 0) salgados = await buscarProdutosComPreco(`name ILIKE '%salgado%'`);
            let doces = await buscarProdutosComPreco(`name ILIKE '%doce%' AND name ILIKE '%tradicional%'`);
            if (doces.length === 0) doces = await buscarProdutosComPreco(`name ILIKE '%doce%' AND name NOT ILIKE '%gourmet%'`);
            if (doces.length === 0) doces = await buscarProdutosComPreco(`name ILIKE '%doce%'`);
            // Refrigerantes com id real (antes eram fixos no front-end)
            //let refrigerantes = await buscarProdutosComPreco(`name ILIKE '%refrigerante%' OR name ILIKE '%refri%' OR name ILIKE '%bebida%'`);
            // ==================== REFRIGERANTES POR TIPO DE KIT ====================
// Kit Festa  -> garrafas 2L
// Festa na Caixa -> latas 350ml
// O filtro é feito pelo nome do produto (volume no nome).
const RX_2L   = /(2\s*l|2\s*litros?|2000\s*ml|garrafa)/i;
const RX_LATA = /(350\s*ml|lata|300\s*ml|310\s*ml|330\s*ml|269\s*ml)/i;

let refrigerantes = await buscarProdutosComPreco(
    `name ILIKE '%refrigerante%' OR name ILIKE '%refri%'`
);

const refrigerantes2L = refrigerantes.filter(r => RX_2L.test(r.name) && !RX_LATA.test(r.name));
const refrigerantesLata = refrigerantes.filter(r => RX_LATA.test(r.name));

res.json({
    success: true,
    data: {
        bolos,
        doces,
        salgados,
        refrigerantes,          // mantido: compatibilidade
        refrigerantes_2l: refrigerantes2L,
        refrigerantes_lata: refrigerantesLata
    }
});
            //res.json({ success: true, data: { bolos, doces, salgados, refrigerantes } });
        } catch (err) {
            console.error('Erro ao buscar sabores:', err);
            res.status(500).json({ success: false, message: 'Erro ao buscar sabores' });
        }
    });
    // ==================== ROTAS PÚBLICAS ====================

    // ==================== TOPPER DO BOLO (produto inativo, uso interno) ====================
app.get('/api/topper', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT p.id, p.name, pp.price
               FROM s_products p
               JOIN s_categories c ON c.id = p.category_id
               JOIN s_product_prices pp ON pp.product_id = p.id AND pp.is_active = true
              WHERE c.name = 'Toppers' AND p.is_active = false
              ORDER BY pp.price ASC
              LIMIT 1`
        );

        if (result.rows.length === 0) {
            return res.json({ success: false, message: 'Topper não cadastrado' });
        }

        const r = result.rows[0];
        res.json({
            success: true,
            data: { id: parseInt(r.id, 10), nome: r.name, preco: parseFloat(r.price) }
        });
    } catch (err) {
        console.error('Erro ao buscar topper:', err);
        res.status(500).json({ success: false, message: 'Erro ao buscar topper' });
    }
});
    app.get('/api/categorias', async (req, res) => {
        try {
            const result = await pool.query('SELECT id, name, slug, description, display_order FROM s_categories ORDER BY display_order');
            res.json({ success: true, data: result.rows });
        } catch (err) {
            console.error('Erro ao buscar categorias:', err);
            res.status(500).json({ success: false, message: 'Erro ao buscar categorias' });
        }
    });
    app.get('/api/config', async (req, res) => {
        res.json({
        success: true,
        data: {
            min_pedido_entrega: MIN_PEDIDO_ENTREGA,
            min_pedido_retirada: MIN_PEDIDO_RETIRADA
        }
        
        });
         console.error('config', res);
    });

    app.get('/api/produtos', async (req, res) => {
        try {
            const { categoria } = req.query;
            let productQuery = 'SELECT p.*, c.name AS categoria_nome, c.display_order AS cat_order FROM s_products p JOIN s_categories c ON c.id = p.category_id WHERE p.is_active = true';
            let params = [];
            if (categoria) {
                productQuery += ' AND c.name = $1';
                params.push(categoria);
            }
            productQuery += ' ORDER BY c.display_order, p.display_order, p.name';
            const products = await pool.query(productQuery, params);
            const result = [];
            for (const p of products.rows) {
                const prices = await pool.query(
                    'SELECT id, price_type, quantity, unit_label, label, price, is_active, opcoes, composicao, regras, regras_quantidades, bolo_kit, total_doces, total_salgados FROM s_product_prices WHERE product_id = $1 AND is_active = true ORDER BY price_type, quantity',
                    [p.id]
                );
                result.push({ ...p, prices: prices.rows });
            }
            res.json({ success: true, data: result });
        } catch (err) {
            console.error('Erro ao buscar produtos:', err);
            res.status(500).json({ success: false, message: 'Erro ao buscar produtos' });
        }
    });
    
    app.get('/api/produtos/:id', async (req, res) => {
        try {
            const product = await pool.query(
                'SELECT p.*, c.name AS categoria_nome FROM s_products p JOIN s_categories c ON c.id = p.category_id WHERE p.id = $1',
                [req.params.id]
            );
            if (product.rows.length === 0) return res.status(404).json({ success: false, message: 'Produto não encontrado' });
            const prices = await pool.query(
                'SELECT * FROM s_product_prices WHERE product_id = $1 AND is_active = true ORDER BY price_type, quantity',
                [req.params.id]
            );
            res.json({ success: true, data: { ...product.rows[0], prices: prices.rows } });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao buscar produto' });
        }
    });
    // POST /api/pedidos - Cliente cria pedido (com validação de horários)
    app.post('/api/pedidos', async (req, res) => {
        try {
            const { nome_cliente, telefone, endereco_rua, endereco_numero, endereco_bairro, endereco_cep, items, itens, valor_total, taxa_entrega, forma_pagamento, tipo_logistica, observacoes, data_entrega, hora_entrega, cliente_id, confirmar_whatsapp,imagens} = req.body;
            if (!nome_cliente || !telefone || !items || !valor_total) {
                return res.status(400).json({ success: false, message: 'Nome, telefone, items e valor total são obrigatórios' });
            }
            let dataEntrega = data_entrega || null;
            let horaEntrega = hora_entrega || null;
            if (dataEntrega && String(dataEntrega).includes('T')) dataEntrega = String(dataEntrega).substring(0, 10);
            if (horaEntrega && String(horaEntrega).includes('T')) horaEntrega = String(horaEntrega).substring(11, 16);
            if (horaEntrega && horaEntrega.length > 5) horaEntrega = horaEntrega.substring(0, 5);
            // VALIDAÇÃO DAS REGRAS DE HORÁRIO
            const validacao = await validarRegrasPedido(
                dataEntrega, horaEntrega, tipo_logistica || 'Entrega', itens
            );
            if (!validacao.ok) {
                return res.status(400).json({ success: false, message: validacao.msg });
            }
            const origemPedido = origemDoPedido(req);
            const ehRetirada = String(tipo_logistica || '').toLowerCase().includes('retirada');
            const minPedido = ehRetirada ? MIN_PEDIDO_RETIRADA : MIN_PEDIDO_ENTREGA;
            const taxaEntregaNum = parseFloat(taxa_entrega) || 0;
const valorTotalNum = parseFloat(valor_total) || 0;
const subtotalProdutos = Math.round((valorTotalNum - taxaEntregaNum) * 100) / 100;

if (minPedido > 0 && subtotalProdutos < minPedido - 0.009) {
    const tipoTxt = ehRetirada ? 'retirada' : 'entrega';
    return res.status(400).json({
        success: false,
        message: 'Pedido mínimo de R$ ' + minPedido.toFixed(2).replace('.', ',')
            + ' em produtos para ' + tipoTxt + '. Seu pedido está em R$ '
            + subtotalProdutos.toFixed(2).replace('.', ',') + '.'
    });
}
            // TODO PEDIDO INICIA COMO PENDENTE (conforme fluxo)
            const statusInicial = 'Pendente';
            const result = await pool.query(
                `INSERT INTO s_pedidos (nome_cliente, telefone, endereco_rua, endereco_numero, endereco_bairro, endereco_cep, items, valor_total, taxa_entrega, forma_pagamento, tipo_logistica, observacoes, data_entrega, hora_entrega, cliente_id, status, sistema, origem)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'1',$17) RETURNING *`,
                [nome_cliente, telefone, endereco_rua || '', endereco_numero || '', endereco_bairro || '', endereco_cep || '', items, valor_total, taxa_entrega || 0, forma_pagamento || '', tipo_logistica || '', observacoes || '', dataEntrega, horaEntrega, cliente_id || null, statusInicial, origemPedido]
            );
            const pedido = result.rows[0];

            if (origemPedido === 'Atendente') {
                try {
                    await pool.query(
                        `INSERT INTO status_historico
                            (pedido_id, status_anterior, status_novo, observacao)
                         VALUES ($1,$2,$3,$4)`,
                        [pedido.id, statusInicial, statusInicial, 'Pedido criado pelo atendente com o código da loja']
                    );
                } catch (errHist) {
                    console.error('Erro ao registrar origem no histórico:', errHist.message);
                }
            }
            if (Array.isArray(itens) && itens.length > 0) {
        
            for (const item of itens) {
            // Quantidade do ITEM (unidades). Na venda por quilo: quantidade = 1
            // e o peso vai para a coluna quantidade_kg.
            const qtdBruta = parseFloat(item.quantidade);
            const quantidade = (item.porQuilo) ? 1 : ((isNaN(qtdBruta) || qtdBruta <= 0) ? 1 : qtdBruta);
            const kgBruto = parseFloat(item.quantidade_kg);
            const quantidade_kg = (item.porQuilo || item.quantidade_kg != null) && !isNaN(kgBruto) && kgBruto > 0
                ? kgBruto
                : null;
            const itemRes = await pool.query(
    `INSERT INTO pedido_itens (pedido_id, product_id, product_name, label, quantidade, quantidade_kg, preco_unitario, preco_total, descricao, observacao)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [
        pedido.id,
        item.product_id || null,
        item.nome || '',
        item.label || '',
        quantidade,
        quantidade_kg,
        parseFloat(item.preco_unitario) || 0,
        parseFloat(item.preco_total) || 0,
        item.descricao || null,
        item.observacao || null
    ]
);
                    const pedidoItemId = itemRes.rows[0].id;
                    // ===== COMPOSIÇÃO (kits e centos): grava cada item escolhido com id e quantidade =====
                    const composicao = Array.isArray(item.composicao_itens) ? item.composicao_itens : [];
                    if (composicao.length > 0) {
                        try {
                            for (const comp of composicao) {
                                if (!comp || !comp.nome) continue;
                                const qc = parseFloat(comp.quantidade);
                                await pool.query(
                                    `INSERT INTO pedido_item_composicao
                                        (pedido_item_id, pedido_id, product_id, product_name, grupo, quantidade, observacao)
                                    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                                    [
                                        pedidoItemId,
                                        pedido.id,
                                        comp.product_id || null,
                                        comp.nome,
                                        comp.grupo || null,
                                        (isNaN(qc) || qc <= 0) ? 1 : qc,
                                        comp.observacao || null
                                    ]
                                );
                            }
                        } catch (errComp) {
                            console.error('ATENÇÃO: erro ao gravar composição do item. A migração migracao_composicao.sql foi executada?', errComp.message);
                        }
                    }
                }
             if (Array.isArray(imagens) && imagens.length > 0) {
            try {
                for (const img of imagens) {
                    if (!img || !img.url) continue;
                    await pool.query(
                        `INSERT INTO pedido_imagens (pedido_id, url, tipo, observacao)
                         VALUES ($1,$2,$3,$4)`,
                        [pedido.id, img.url, img.tipo || 'decoracao', img.observacao || null]
                    );
                }
            } catch (errImg) {
                console.error('Erro ao gravar imagens do pedido:', errImg.message);
            }
        }
            if (confirmar_whatsapp) {
                const token = crypto.randomBytes(32).toString('hex');
                const expiraEm = new Date(Date.now() + 30 * 60 * 1000);
                await pool.query(
                    'INSERT INTO tokens_confirmacao (pedido_id, telefone, token, expira_em) VALUES ($1,$2,$3,$4)',
                    [pedido.id, telefone, token, expiraEm]
                );
                const link = `${SITE_URL}/confirmar.html?token=${token}`;
                await enviarWebhookConfirmacao(link, telefone, nome_cliente);
                return res.status(201).json({ success: true, data: pedido, link_confirmacao: link, message: 'Pedido criado! Confirme pelo link.' });
            }
            res.status(201).json({ success: true, data: pedido, message: 'Pedido criado com sucesso!' });
        }
        } catch (err) {
            console.error('Erro ao criar pedido:', err);
            res.status(500).json({ success: false, message: 'Erro ao criar pedido' });
        }
    });
    // Calcular custo de entrega
    app.post('/api/entrega/calcular', async (req, res) => {
        try {
            const { endereco, subtotal } = req.body;
            if (!endereco) return res.status(400).json({ success: false, message: 'Endereço obrigatório' });
            const resultado = await calcularCustoEntrega(endereco, subtotal || 0);
            if (resultado.erro) return res.status(400).json({ success: false, message: resultado.erro });
            res.json({ success: true, data: resultado });
        } catch (err) {
            console.error('Erro ao calcular entrega:', err);
            res.status(500).json({ success: false, message: 'Erro ao calcular entrega' });
        }
    });

    // ==================== VALIDAÇÃO DE CANCELAMENTO PELO CLIENTE ====================
const STATUS_CANCELAVEIS = ['Pendente', 'Aguardando Pagamento', 'Confirmado'];

app.post('/api/pedidos/:id/cancelamento-validar', async (req, res) => {
    try {
        const { telefone } = req.body || {};

        if (!telefone) {
            return res.status(400).json({ success: false, message: 'Telefone é obrigatório' });
        }

        const telefoneLimpo = String(telefone).replace(/\D/g, '');
        if (telefoneLimpo.length < 10) {
            return res.status(400).json({ success: false, message: 'Telefone inválido' });
        }

        const result = await pool.query(
            `SELECT id, status, nome_cliente, telefone, valor_total,
                    data_entrega, hora_entrega, data_criacao
               FROM s_pedidos
              WHERE id = $1`,
            [req.params.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }

        const pedido = result.rows[0];

        // Mesma proteção usada na consulta: o telefone precisa ser dono do pedido
        const telBanco = String(pedido.telefone || '').replace(/\D/g, '');
        if (telBanco !== telefoneLimpo) {
            return res.status(403).json({
                success: false,
                message: 'Telefone não corresponde a este pedido'
            });
        }

        const podeCancelar = STATUS_CANCELAVEIS.includes(pedido.status);

        return res.json({
            success: true,
            pode_cancelar: podeCancelar,
            status: pedido.status,
            pedido: {
                id: pedido.id,
                nome_cliente: pedido.nome_cliente,
                valor_total: pedido.valor_total,
                data_entrega: pedido.data_entrega,
                hora_entrega: pedido.hora_entrega,
                data_criacao: pedido.data_criacao
            },
            message: podeCancelar
                ? 'Pedido disponível para cancelamento.'
                : 'Este pedido já está em "' + pedido.status +
                  '" e não pode mais ser cancelado pelo site. Fale com nosso atendimento pelo WhatsApp.'
        });

    } catch (err) {
        console.error('Erro ao validar cancelamento:', err);
        res.status(500).json({ success: false, message: 'Erro ao validar cancelamento' });
    }
});
    // Confirmar pedido pelo link
    app.get('/api/pedidos/confirmar/:token', async (req, res) => {
        try {
            const result = await pool.query(
                `SELECT tc.*, p.status FROM tokens_confirmacao tc
                JOIN s_pedidos p ON p.id = tc.pedido_id
                WHERE tc.token = $1`,
                [req.params.token]
            );
            if (result.rows.length === 0) {
                return res.status(400).json({ success: false, message: 'Link inválido ou expirado. Solicite um novo link.' });
            }
            const token = result.rows[0];
            if (token.confirmado) {
                return res.json({ success: true, message: 'Este pedido já foi confirmado anteriormente!', pedido_id: token.pedido_id });
            }
            if (new Date(token.expira_em) < new Date()) {
                return res.status(400).json({ success: false, message: 'Link expirado. Faça um novo pedido ou solicite outro link.' });
            }
            await pool.query('UPDATE tokens_confirmacao SET confirmado = true WHERE id = $1', [token.id]);
            await pool.query('UPDATE s_pedidos SET status = $1 WHERE id = $2', ['Pendente', token.pedido_id]);
            await pool.query(
                'INSERT INTO status_historico (pedido_id, status_anterior, status_novo, observacao) VALUES ($1,$2,$3,$4)',
                [token.pedido_id, token.status || 'Pendente', 'Pendente', 'Confirmado pelo link']
            );
            res.json({ success: true, message: 'Pedido confirmado com sucesso!', pedido_id: token.pedido_id });
        } catch (err) {
            console.error('Erro ao confirmar pedido:', err);
            res.status(500).json({ success: false, message: 'Erro ao confirmar pedido' });
        }
    });
    async function enviarWebhookConfirmacao(link, telefone, nome) {
        try {
            const res = await fetch(WEBHOOK_CONFIRMACAO, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    telefone: telefone,
                    nome: nome,
                    mensagem: 'Clique no link para abaixo para Confirmar seu Pedido',
                    link: link
                })
            });
            console.log('Webhook de confirmação enviado:', res.status);
            return true;
        } catch (err) {
            console.error('Erro ao enviar webhook:', err.message);
            return false;
        }
    }
    async function enviarWebhookVerificacao(numero, codigo) {
        try {
            const res = await fetch(WEBHOOK_VERIFICACAO, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mensagem: `Seu código de verificação é ${codigo}`,
                    numero: numero,
                    codigo: codigo
                })
            });
            console.log('Webhook de verificação enviado:', res.status);
            return true;
        } catch (err) {
            console.error('Erro ao enviar webhook de verificação:', err.message);
            return false;
        }
    }
    async function enviarWebhookVerificacaoSMS(numero, codigo) {
        try {
            const res = await fetch(WEBHOOK_CONFIRMACAO, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mensagem: `Seu código de verificação é ${codigo}`,
                    numero: numero,
                    codigo: codigo
                })
            });
            console.log('Webhook de verificação enviado:', res.status);
            return true;
        } catch (err) {
            console.error('Erro ao enviar webhook de verificação:', err.message);
            return false;
        }
    }
    // Calcula o frete pela tabela de faixas
function calcularFretePorDistancia(distanciaKm) {
    const km = parseFloat(distanciaKm) || 0;
    if (km <= 0) return 0;
    // Acima de 10 km: R$ 2,22 por quilômetro (distância total)
    if (km > 10) {
        return Math.round(km * FRETE_ACIMA_10_POR_KM * 100) / 100;
    }
    // Até 10 km: valor fechado da faixa
    for (const faixa of TABELA_FRETE) {
        if (km <= faixa.ate) return faixa.valor;
    }
    return TABELA_FRETE[TABELA_FRETE.length - 1].valor;
}

async function calcularCustoEntrega(endereco, subtotal) {
    if (!GOOGLE_MAPS_API_KEY) {
        return { erro: 'API do Google Maps não configurada' };
    }
    const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${encodeURIComponent(LOJA_ORIGEM)}&destinations=${encodeURIComponent(endereco)}&key=${GOOGLE_MAPS_API_KEY}&mode=driving&language=pt-BR`;
    const res = await fetch(url);
    const json = await res.json();
    if (json.status !== 'OK' || !json.rows || !json.rows[0] || !json.rows[0].elements || !json.rows[0].elements[0]) {
        return { erro: 'Não foi possível calcular a distância' };
    }
    const element = json.rows[0].elements[0];
    if (element.status !== 'OK') {
        return { erro: 'Endereço não encontrado' };
    }
    const distanciaKm = element.distance.value / 1000;
    let custo = calcularFretePorDistancia(distanciaKm);
    if (FRETE_GRATIS_ACIMA > 0 && subtotal >= FRETE_GRATIS_ACIMA) {
        custo = 0;
    }
    custo = Math.round(custo * 100) / 100;
    return {
        distancia_km: Math.round(distanciaKm * 100) / 100,
        custo_entrega: custo,
        distancia_texto: element.distance.text,
        duracao_texto: element.duration.text,
        faixa_aplicada: distanciaKm > 10
            ? 'Acima de 10 km — R$ ' + FRETE_ACIMA_10_POR_KM.toFixed(2).replace('.', ',') + '/km'
            : 'Até ' + Math.ceil(distanciaKm) + ' km'
    };
}
    // ==================== ROTAS DE AUTENTICAÇÃO ====================
    app.post('/api/auth/login', async (req, res) => {
        try {
            const { email, senha } = req.body;
            if (!email || !senha) return res.status(400).json({ success: false, message: 'Email e senha obrigatórios' });
            const result = await pool.query('SELECT * FROM usuarios WHERE email = $1', [email]);
            if (result.rows.length === 0) return res.status(401).json({ success: false, message: 'Credenciais inválidas' });
            const usuario = result.rows[0];
            const senhaValida = await bcrypt.compare(senha, usuario.senha_hash);
            if (!senhaValida) return res.status(401).json({ success: false, message: 'Credenciais inválidas' });
            const token = jwt.sign({ id: usuario.id, nome: usuario.nome, email: usuario.email }, JWT_SECRET, { expiresIn: '24h' });
            res.json({ success: true, token, usuario: { id: usuario.id, nome: usuario.nome, email: usuario.email } });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro interno do servidor' });
        }
    });
    app.get('/api/auth/me', authMiddleware, async (req, res) => {
        try {
            const result = await pool.query('SELECT id, nome, email, created_at FROM usuarios WHERE id = $1', [req.usuario.id]);
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Usuário não encontrado' });
            res.json({ success: true, usuario: result.rows[0] });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro interno' });
        }
    });
    app.get('/api/frete/tabela', (req, res) => {
    res.json({
        success: true,
        data: {
            faixas: TABELA_FRETE,
            acima_de_10_por_km: FRETE_ACIMA_10_POR_KM,
            frete_gratis_acima: FRETE_GRATIS_ACIMA
        }
    });
});
    // ==================== AUTENTICAÇÃO DO CLIENTE ====================
    app.post('/api/auth/cliente/registrar', async (req, res) => {
        try {
            const { nome, telefone, senha } = req.body;
            if (!nome || !telefone || !senha) {
                return res.status(400).json({ success: false, message: 'Nome, telefone e senha são obrigatórios' });
            }
            const telefoneLimpo = telefone.replace(/\D/g, '');
            if (telefoneLimpo.length < 10) {
                return res.status(400).json({ success: false, message: 'Telefone inválido' });
            }
            const existente = await pool.query('SELECT * FROM clientes WHERE telefone = $1', [telefoneLimpo]);
            if (existente.rows.length > 0) {
                return res.status(400).json({ success: false, message: 'Este telefone já está cadastrado. Faça login.' });
            }
            const senhaHash = await bcrypt.hash(senha, 10);
            const result = await pool.query(
                'INSERT INTO clientes (nome, telefone, senha_hash) VALUES ($1, $2, $3) RETURNING id, nome, telefone',
                [nome, telefoneLimpo, senhaHash]
            );
            const token = jwt.sign({ id: result.rows[0].id, tipo: 'cliente' }, JWT_SECRET, { expiresIn: '30d' });
            res.status(201).json({ success: true, token, cliente: result.rows[0], message: 'Conta criada!' });
        } catch (err) {
            console.error('Erro ao registrar cliente:', err);
            res.status(500).json({ success: false, message: 'Erro ao registrar' });
        }
    });
    app.post('/api/auth/cliente/login', async (req, res) => {
        try {
            const { telefone, senha } = req.body;
            if (!telefone || !senha) {
                return res.status(400).json({ success: false, message: 'Telefone e senha são obrigatórios' });
            }
            const telefoneLimpo = telefone.replace(/\D/g, '');
            const result = await pool.query('SELECT * FROM clientes WHERE telefone = $1', [telefoneLimpo]);
            if (result.rows.length === 0) {
                return res.status(401).json({ success: false, message: 'Telefone não cadastrado' });
            }
            const cliente = result.rows[0];
            const senhaValida = await bcrypt.compare(senha, cliente.senha_hash);
            if (!senhaValida) {
                return res.status(401).json({ success: false, message: 'Senha incorreta' });
            }
            const token = jwt.sign({ id: cliente.id, tipo: 'cliente' }, JWT_SECRET, { expiresIn: '30d' });
            res.json({ success: true, token, cliente: { id: cliente.id, nome: cliente.nome, telefone: cliente.telefone } });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro no login' });
        }
    });
    app.post('/api/auth/cliente/enviar-codigo', async (req, res) => {
        try {
            const { telefone } = req.body;
            if (!telefone) return res.status(400).json({ success: false, message: 'Telefone obrigatório' });
            const telefoneLimpo = String(telefone).replace(/\D/g, '');
            if (telefoneLimpo.length < 10) return res.status(400).json({ success: false, message: 'Telefone inválido' });
            const codigo = String(Math.floor(1000 + Math.random() * 9000));
            await pool.query('UPDATE codigos_verificacao SET usado = true WHERE telefone = $1', [telefoneLimpo]);
            await pool.query(`INSERT INTO codigos_verificacao (telefone, codigo, expira_em)
                            VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`,
                            [telefoneLimpo, codigo]);
            await enviarWebhookVerificacao(telefoneLimpo, codigo); // aqui envia whats
            res.json({ success: true, message: 'Código enviado para seu WhatsApp!' });
            //await enviarWebhookVerificacaoSMS(telefoneLimpo, codigo)
        // res.json({ success: true, message: 'Código enviado por SMS para '+telefoneLimpo});
        } catch (err) {
            console.error('Erro ao enviar código:', err);
            res.status(500).json({ success: false, message: 'Erro ao enviar código' });
        }
    });
    app.post('/api/auth/cliente/validar-codigo', async (req, res) => {
    try {
        const { telefone, codigo } = req.body;

        if (!telefone || !codigo) {
            return res.status(400).json({ success: false, message: 'Telefone e código são obrigatórios' });
        }

        const telefoneLimpo = String(telefone).replace(/\D/g, '');
        const codigoLimpo = String(codigo).replace(/\D/g, '');

        if (telefoneLimpo.length < 10) {
            return res.status(400).json({ success: false, message: 'Telefone inválido' });
        }
        if (!codigoLimpo) {
            return res.status(400).json({ success: false, message: 'Código inválido ou expirado' });
        }

        const chave = chaveTentativas(req, telefoneLimpo);

        if (tentativasExcedidas(chave)) {
            return res.status(429).json({
                success: false,
                message: 'Muitas tentativas inválidas. Aguarde alguns minutos e tente novamente.'
            });
        }

        // ===== 1) CÓDIGO DA LOJA (atendente) =====
        if (CODIGO_ADMIN_PEDIDO && codigosIguais(codigoLimpo, CODIGO_ADMIN_PEDIDO)) {
            TENTATIVAS_CODIGO.delete(chave);
            console.log('[confirmacao] Liberado por código da loja. Telefone:', telefoneLimpo);
            return res.json({
                success: true,
                admin: true,
                message: 'Pedido liberado pelo código da loja.'
            });
        }

        // ===== 2) CÓDIGO ENVIADO AO CLIENTE =====
        if (codigoLimpo.length !== 4) {
            registrarTentativa(chave);
            return res.status(400).json({ success: false, message: 'Código deve ter 4 dígitos' });
        }

        const result = await pool.query(
            `SELECT * FROM codigos_verificacao
             WHERE telefone = $1 AND codigo = $2 AND usado = false AND expira_em > NOW()
             ORDER BY id DESC LIMIT 1`,
            [telefoneLimpo, codigoLimpo]
        );

        if (result.rows.length === 0) {
            registrarTentativa(chave);
            return res.status(400).json({ success: false, message: 'Código inválido ou expirado' });
        }

        await pool.query('UPDATE codigos_verificacao SET usado = true WHERE id = $1', [result.rows[0].id]);
        TENTATIVAS_CODIGO.delete(chave);

        res.json({ success: true, admin: false, message: 'Código validado!' });

    } catch (err) {
        console.error('Erro ao validar código:', err);
        res.status(500).json({ success: false, message: 'Erro ao validar código' });
    }
});
    app.post('/api/auth/cliente/recuperar-enviar-codigo', async (req, res) => {
        try {
            const { telefone } = req.body;
            if (!telefone) return res.status(400).json({ success: false, message: 'Telefone obrigatório' });
            const telefoneLimpo = String(telefone).replace(/\D/g, '');
            if (telefoneLimpo.length < 10) return res.status(400).json({ success: false, message: 'Telefone inválido' });
            const existente = await pool.query('SELECT * FROM clientes WHERE telefone = $1', [telefoneLimpo]);
            if (existente.rows.length === 0) {
                return res.status(400).json({ success: false, message: 'Telefone não cadastrado. Crie uma conta primeiro.' });
            }
            const codigo = String(Math.floor(1000 + Math.random() * 9000));
            await pool.query('UPDATE codigos_verificacao SET usado = true WHERE telefone = $1', [telefoneLimpo]);
            await pool.query(
                `INSERT INTO codigos_verificacao (telefone, codigo, expira_em)
                VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`,
                [telefoneLimpo, codigo]
            );
           await enviarWebhookVerificacao(telefoneLimpo, codigo);
            res.json({ success: true, message: 'Código enviado para seu WhatsApp!' });
        } catch (err) {
            console.error('Erro ao enviar código de recuperação:', err);
            res.status(500).json({ success: false, message: 'Erro ao enviar código' });
        }
    });
    app.post('/api/auth/cliente/recuperar-validar-codigo', async (req, res) => {
        try {
            const { telefone, codigo } = req.body;
            if (!telefone || !codigo) return res.status(400).json({ success: false, message: 'Telefone e código são obrigatórios' });
            const telefoneLimpo = String(telefone).replace(/\D/g, '');
            const codigoLimpo = String(codigo).replace(/\D/g, '');
            const result = await pool.query(
                `SELECT * FROM codigos_verificacao
                WHERE telefone = $1 AND codigo = $2 AND usado = false AND expira_em > NOW()
                ORDER BY id DESC LIMIT 1`,
                [telefoneLimpo, codigoLimpo]
            );
            if (result.rows.length === 0) {
                return res.status(400).json({ success: false, message: 'Código inválido ou expirado' });
            }
            res.json({ success: true, message: 'Código validado!' });
        } catch (err) {
            console.error('Erro ao validar código de recuperação:', err);
            res.status(500).json({ success: false, message: 'Erro ao validar código' });
        }
    });
    app.post('/api/auth/cliente/recuperar-redefinir', async (req, res) => {
        try {
            const { telefone, codigo, nova_senha } = req.body;
            if (!telefone || !codigo || !nova_senha) {
                return res.status(400).json({ success: false, message: 'Telefone, código e nova senha são obrigatórios' });
            }
            if (nova_senha.length < 4) {
                return res.status(400).json({ success: false, message: 'A senha deve ter no mínimo 4 dígitos' });
            }
            const telefoneLimpo = String(telefone).replace(/\D/g, '');
            const codigoLimpo = String(codigo).replace(/\D/g, '');
            const result = await pool.query(
                `SELECT * FROM codigos_verificacao
                WHERE telefone = $1 AND codigo = $2 AND usado = false AND expira_em > NOW()
                ORDER BY id DESC LIMIT 1`,
                [telefoneLimpo, codigoLimpo]
            );
            if (result.rows.length === 0) {
                return res.status(400).json({ success: false, message: 'Código inválido ou expirado' });
            }
            const senhaHash = await bcrypt.hash(nova_senha, 10);
            await pool.query('UPDATE clientes SET senha_hash = $1 WHERE telefone = $2', [senhaHash, telefoneLimpo]);
            await pool.query('UPDATE codigos_verificacao SET usado = true WHERE id = $1', [result.rows[0].id]);
            res.json({ success: true, message: 'Senha redefinida com sucesso! Faça login.' });
        } catch (err) {
            console.error('Erro ao redefinir senha:', err);
            res.status(500).json({ success: false, message: 'Erro ao redefinir senha' });
        }
    });
    function authClienteMiddleware(req, res, next) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ success: false, message: 'Token não fornecido' });
        const token = authHeader.split(' ')[1];
        try {
            const decoded = jwt.verify(token, JWT_SECRET);
            if (decoded.tipo !== 'cliente') throw new Error('Token inválido');
            req.cliente = decoded;
            next();
        } catch (err) {
            return res.status(401).json({ success: false, message: 'Token inválido ou expirado' });
        }
    }
    app.get('/api/meus-pedidos', authClienteMiddleware, async (req, res) => {
        try {
            const result = await pool.query(
                'SELECT * FROM s_pedidos WHERE cliente_id = $1 ORDER BY data_criacao DESC',
                [req.cliente.id]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao buscar pedidos' });
        }
    });
    // ==================== CONSULTA DE PEDIDOS PELO CLIENTE ====================
    app.post('/api/pedidos/consulta', async (req, res) => {
        try {
            const { telefone } = req.body;
            if (!telefone) return res.status(400).json({ success: false, message: 'Telefone obrigatório' });
            const telefoneLimpo = String(telefone).replace(/\D/g, '');
            if (telefoneLimpo.length < 10) return res.status(400).json({ success: false, message: 'Telefone inválido' });
            const result = await pool.query(
                'SELECT id, nome_cliente, telefone, items, valor_total, taxa_entrega, forma_pagamento, tipo_logistica, data_entrega, hora_entrega, status, data_criacao FROM s_pedidos WHERE telefone = $1 ORDER BY data_criacao DESC',
                [telefoneLimpo]
            );
            res.json({ success: true, data: result.rows });
        } catch (err) {
            console.error('Erro ao consultar pedidos:', err);
            res.status(500).json({ success: false, message: 'Erro ao consultar pedidos' });
        }
    });
    app.post('/api/pedidos/consulta/:id', async (req, res) => {
        try {
            const { telefone } = req.body;
            if (!telefone) return res.status(400).json({ success: false, message: 'Telefone obrigatório' });
            const telefoneLimpo = String(telefone).replace(/\D/g, '');
            const result = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
            const pedido = result.rows[0];
            if (String(pedido.telefone).replace(/\D/g, '') !== telefoneLimpo) {
                return res.status(403).json({ success: false, message: 'Telefone não corresponde a este pedido' });
            }
            const historico = await pool.query('SELECT * FROM status_historico WHERE pedido_id = $1 ORDER BY created_at DESC', [req.params.id]);
            const itens = await pool.query('SELECT * FROM pedido_itens WHERE pedido_id = $1 ORDER BY id', [req.params.id]);
            // Composição dos kits e centos (itens escolhidos com id e quantidade, sem preço)
            const composicao = await pool.query(
                'SELECT * FROM pedido_item_composicao WHERE pedido_id = $1 ORDER BY pedido_item_id, id',
                [req.params.id]
            );
            const itensComComposicao = itens.rows.map(i => ({
                ...i,
                composicao: composicao.rows.filter(c => String(c.pedido_item_id) === String(i.id))
            }));
            const imagens = await pool.query(
            'SELECT * FROM pedido_imagens WHERE pedido_id = $1 ORDER BY id',
            [req.params.id]
        );
        res.json({ success: true, data: pedido, historico: historico.rows, itens: itensComComposicao, composicao: composicao.rows, imagens: imagens.rows });;
        } catch (err) {
            console.error('Erro ao buscar detalhe do pedido:', err);
            res.status(500).json({ success: false, message: 'Erro ao buscar detalhe do pedido' });
        }
    });
    app.get('/meus-pedidos.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'meus-pedidos.html'));
    });
    app.get('/login.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'login.html'));
    });
    app.get('/cadastro.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'cadastro.html'));
    });
    app.get('/recuperar.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'recuperar.html'));
    });
       // ==================== GESTÃO DE PRODUTOS (ADMIN) ====================
    // Lista TODOS os produtos (ativos e inativos) com todos os preços
    app.get('/api/produtos-admin', authMiddleware, async (req, res) => {
        try {
            const products = await pool.query(
                `SELECT p.*, c.name AS categoria_nome, c.display_order AS cat_order
                FROM s_products p
                JOIN s_categories c ON c.id = p.category_id
                ORDER BY c.display_order, p.display_order, p.name`
            );
            const result = [];
            for (const p of products.rows) {
                const prices = await pool.query(
                    'SELECT * FROM s_product_prices WHERE product_id = $1 ORDER BY price_type, quantity',
                    [p.id]
                );
                result.push({ ...p, prices: prices.rows });
            }
            res.json({ success: true, data: result });
        } catch (err) {
            console.error('Erro ao listar produtos (admin):', err);
            res.status(500).json({ success: false, message: 'Erro ao listar produtos' });
        }
    });
    // ==================== ROTAS ADMIN (PROTEGIDAS) ====================
    app.get('/api/pedidos', authMiddleware, async (req, res) => {
        try {
            const page = parseInt(req.query.page) || 1;
            const limit = parseInt(req.query.limit) || 20;
            const offset = (page - 1) * limit;
            const search = req.query.search || '';
            const status = req.query.status || '';
            let where = [], params = [], pi = 1;
            if (search) {
                where.push(`(p.nome_cliente ILIKE $${pi} OR p.items ILIKE $${pi} OR p.telefone ILIKE $${pi} OR CAST(p.id AS TEXT) ILIKE $${pi})`);
                params.push(`%${search}%`); pi++;
            }
            if (status) { where.push(`p.status = $${pi}`); params.push(status); pi++; }
            const wc = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';
            const count = await pool.query(`SELECT COUNT(*) FROM s_pedidos p ${wc}`, params);
            const total = parseInt(count.rows[0].count);
            const result = await pool.query(`SELECT p.* FROM s_pedidos p ${wc} ORDER BY p.data_criacao DESC LIMIT $${pi} OFFSET $${pi+1}`, [...params, limit, offset]);
            const stats = await pool.query(`SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status='Pendente')::int AS pendentes,
                COUNT(*) FILTER (WHERE status='Aguardando Pagamento')::int AS aguardando_pagamento,
                COUNT(*) FILTER (WHERE status='Em Producao')::int AS em_producao,
                COUNT(*) FILTER (WHERE status='Pedido Pronto')::int AS pedido_pronto,
                COUNT(*) FILTER (WHERE status='Aguardando Retirada')::int AS aguardando_retirada,
                COUNT(*) FILTER (WHERE status='Saiu Para Entrega')::int AS saiu_para_entrega,
                COUNT(*) FILTER (WHERE status='Entregue')::int AS entregues,
                COUNT(*) FILTER (WHERE status='Finalizado')::int AS finalizados,
                COUNT(*) FILTER (WHERE status='Confirmado')::int AS confirmados,
                COUNT(*) FILTER (WHERE status='Cancelado')::int AS cancelados FROM s_pedidos`);
            res.json({ success: true, data: result.rows, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, stats: stats.rows[0] });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao listar pedidos' });
        }
    });
    app.get('/api/pedidos/:id', authMiddleware, async (req, res) => {
        try {
            const result = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
            const historico = await pool.query('SELECT sh.*, u.nome AS usuario_nome FROM status_historico sh LEFT JOIN usuarios u ON u.id = sh.usuario_id WHERE sh.pedido_id = $1 ORDER BY sh.created_at DESC', [req.params.id]);
            // Itens com categoria e local de produção
            const itens = await pool.query(
                `SELECT pi.*, c.name AS categoria, c.local_producao AS local_producao
                FROM pedido_itens pi
                LEFT JOIN s_products p ON p.id = pi.product_id
                LEFT JOIN s_categories c ON c.id = p.category_id
                WHERE pi.pedido_id = $1 ORDER BY pi.id`,
                [req.params.id]
            );
            // Composição dos kits e centos (itens escolhidos com id e quantidade, sem preço)
            const composicao = await pool.query(
                `SELECT pic.*, c.name AS categoria_produto, c.local_producao AS local_producao
                FROM pedido_item_composicao pic
                LEFT JOIN s_products p ON p.id = pic.product_id
                LEFT JOIN s_categories c ON c.id = p.category_id
                WHERE pic.pedido_id = $1
                ORDER BY pic.pedido_item_id, pic.id`,
                [req.params.id]
            );
            const itensComComposicao = itens.rows.map(i => ({
                ...i,
                composicao: composicao.rows.filter(c => String(c.pedido_item_id) === String(i.id))
            }));
            const imagens = await pool.query(
            'SELECT * FROM pedido_imagens WHERE pedido_id = $1 ORDER BY id',
            [req.params.id]
        );
            res.json({ success: true, data: result.rows[0], historico: historico.rows, itens: itensComComposicao, composicao: composicao.rows, imagens: imagens.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao buscar pedido' });
        }
    });
    app.put('/api/pedidos/:id/status', authMiddleware, async (req, res) => {
        try {
            const { status, observacao } = req.body;
            const validos = ['Pendente', 'Aguardando Pagamento', 'Confirmado', 'Em Producao', 'Pedido Pronto', 'Aguardando Retirada', 'Saiu Para Entrega', 'Entregue', 'Finalizado', 'Cancelado'];
            if (!validos.includes(status)) return res.status(400).json({ success: false, message: 'Status inválido' });
            const atual = await pool.query('SELECT status FROM s_pedidos WHERE id = $1', [req.params.id]);
            if (atual.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
            const antigo = atual.rows[0].status;
            await pool.query('UPDATE s_pedidos SET status = $1 WHERE id = $2', [status, req.params.id]);
            await pool.query('INSERT INTO status_historico (pedido_id, status_anterior, status_novo, observacao, usuario_id) VALUES ($1,$2,$3,$4,$5)', [req.params.id, antigo, status, observacao || null, req.usuario.id]);
            const result = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
            res.json({ success: true, data: result.rows[0], message: `Status atualizado para "${status}"` });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao atualizar status' });
        }
    });
    // ==================== STATUS DE PAGAMENTO (CONTROLE SEPARADO) ====================
app.put('/api/pedidos/:id/status-pagamento', authMiddleware, async (req, res) => {
    try {
        const { status_pagamento, valor_pago } = req.body;
        const validos = ['Não Pago', 'Pago Parcialmente', 'Pago Total', 'Receber na Entrega'];
        if (!validos.includes(status_pagamento)) {
            return res.status(400).json({ success: false, message: 'Status de pagamento inválido' });
        }
        const pedido = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
        if (pedido.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        const p = pedido.rows[0];
        const total = parseFloat(p.valor_total || 0);
        let novoPago = parseFloat(p.valor_pago || 0);

        if (status_pagamento === 'Não Pago') {
            novoPago = 0;
        } else if (status_pagamento === 'Pago Total') {
            const restante = Math.max(total - novoPago, 0);
            if (restante > 0) {
                await pool.query(
                    'INSERT INTO pedido_pagamentos (pedido_id, valor, forma_pagamento, observacao, usuario_id) VALUES ($1,$2,$3,$4,$5)',
                    [p.id, restante, p.forma_pagamento || '', 'Pagamento total registrado', req.usuario.id]
                );
            }
            novoPago = total;
        } else if (status_pagamento === 'Pago Parcialmente') {
            const vp = parseFloat(valor_pago);
            if (!vp || vp <= 0) return res.status(400).json({ success: false, message: 'Informe o valor pago' });
            if (vp >= total - 0.009) return res.status(400).json({ success: false, message: 'Valor igual ou maior que o total. Use "Pago Total".' });
            await pool.query(
                'INSERT INTO pedido_pagamentos (pedido_id, valor, forma_pagamento, observacao, usuario_id) VALUES ($1,$2,$3,$4,$5)',
                [p.id, vp, p.forma_pagamento || '', 'Pagamento parcial registrado', req.usuario.id]
            );
            novoPago = vp;
        }
        // 'Receber na Entrega': apenas marca o status, valor_pago permanece

        await pool.query('UPDATE s_pedidos SET status_pagamento = $1, valor_pago = $2 WHERE id = $3', [status_pagamento, novoPago, p.id]);
        await pool.query(
            'INSERT INTO status_historico (pedido_id, status_anterior, status_novo, observacao, usuario_id) VALUES ($1,$2,$3,$4,$5)',
            [p.id, p.status, p.status, 'Pagamento: ' + status_pagamento + (novoPago > 0 ? ' (R$ ' + novoPago.toFixed(2) + ')' : ''), req.usuario.id]
        );
        res.json({ success: true, message: 'Pagamento: ' + status_pagamento, status_pagamento: status_pagamento, valor_pago: novoPago });
    } catch (err) {
        console.error('Erro ao atualizar status de pagamento:', err);
        res.status(500).json({ success: false, message: 'Erro ao atualizar status de pagamento' });
    }
});

    // ==================== ENVIO DE PIX PARA O CLIENTE ====================
app.post('/api/pedidos/:id/enviar-pix', authMiddleware, async (req, res) => {
    try {
        const pedido = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
        if (pedido.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        const p = pedido.rows[0];
        if (!p.telefone) return res.status(400).json({ success: false, message: 'Pedido não tem telefone' });

       // Valor do PIX: total ou parcial (informado no body.valor)
        const valorPix = parseFloat(req.body.valor) > 0
            ? parseFloat(req.body.valor)
            : parseFloat(p.valor_total || 0);
        const pix = new Pix(
            PIX_CHAVE,
            'Pedido #' + String(p.id).padStart(3, '0'),
            PIX_NOME,
            PIX_CIDADE,
            'PED' + String(p.id).padStart(6, '0'),
            valorPix
        );
        const payloadPix = pix.getPayload();

        // Envia ao webhook n8n (entrega ao cliente via WhatsApp)
          await fetch(WEBHOOK_PIX, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                tipomsg: 'PIX',
                pedido_id: p.id,
                valor_total: parseFloat(p.valor_total || 0),
                telefone: p.telefone,
                chavepix: PIX_CHAVE,
                pix_payload: payloadPix,
                nome_cliente: p.nome_cliente,
                valor_pix: valorPix,
                mensagem: 'Segue o PIX para pagamento do seu pedido #' + String(p.id).padStart(3, '0')
            })
        });

        // Registra no histórico
        await pool.query(
            'INSERT INTO status_historico (pedido_id, status_anterior, status_novo, observacao, usuario_id) VALUES ($1,$2,$3,$4,$5)',
            [p.id, p.status, p.status, 'PIX enviado ao cliente (R$ ' + parseFloat(p.valor_total || 0).toFixed(2) + ')', req.usuario.id]
        );

        res.json({ success: true, message: 'PIX enviado ao cliente!', pix_payload: payloadPix });
    } catch (err) {
        console.error('Erro ao enviar PIX:', err);
        res.status(500).json({ success: false, message: 'Erro ao enviar PIX' });
    }
});
app.post('/api/pedidos/:id/notificar', authMiddleware, async (req, res) => {
    try {
        const { tipomsg } = req.body;
        const tiposValidos = ['confirmado', 'aguardando_retirada', 'saiu_entrega', 'entregue'];
        if (!tiposValidos.includes(tipomsg)) {
            return res.status(400).json({ success: false, message: 'Tipo de mensagem inválido' });
        }
        const pedido = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
        if (pedido.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        const p = pedido.rows[0];
        if (!p.telefone) return res.status(400).json({ success: false, message: 'Pedido não tem telefone' });
   
        await fetch(WEBHOOK_PIX, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                tipomsg: tipomsg,
                pedido_id: p.id,
                valor_total: parseFloat(p.valor_total || 0),
                telefone: p.telefone,
                chavepix: PIX_CHAVE,
                nome_cliente: p.nome_cliente,
                tipo_logistica: p.tipo_logistica || '',
                data_entrega: p.data_entrega || '',
                hora_entrega: p.hora_entrega || '',
                mensagem: 'Atualização do pedido #' + String(p.id).padStart(3, '0'),
                status: tipomsg
            })
        });

        await pool.query(
            'INSERT INTO status_historico (pedido_id, status_anterior, status_novo, observacao, usuario_id) VALUES ($1,$2,$3,$4,$5)',
            [p.id, p.status, p.status, 'Mensagem "' + tipomsg + '" enviada ao cliente', req.usuario.id]
        );

        res.json({ success: true, message: 'Mensagem enviada ao cliente!' });
    } catch (err) {
        console.error('Erro ao enviar notificação:', err);
        res.status(500).json({ success: false, message: 'Erro ao enviar notificação' });
    }
});
    app.post('/api/pedidos/:id/mensagem', authMiddleware, async (req, res) => {
        try {
            const { mensagem } = req.body;
            if (!mensagem) return res.status(400).json({ success: false, message: 'Mensagem obrigatória' });
            const pedido = await pool.query('SELECT * FROM s_pedidos WHERE id = $1', [req.params.id]);
            if (pedido.rows.length === 0) return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
            const p = pedido.rows[0];
            if (!p.telefone) return res.status(400).json({ success: false, message: 'Pedido não tem telefone' });
            await pool.query('INSERT INTO mensagens (pedido_id, telefone, mensagem, enviado_por) VALUES ($1,$2,$3,$4)', [req.params.id, p.telefone, mensagem, req.usuario.id]);
            res.json({ success: true, message: 'Mensagem registrada', data: { telefone: p.telefone, mensagem } });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao registrar mensagem' });
        }
    });
    app.get('/api/stats', authMiddleware, async (req, res) => {
        try {
            const result = await pool.query(`SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status='Pendente')::int AS pendentes,
                COUNT(*) FILTER (WHERE status='Aguardando Pagamento')::int AS aguardando_pagamento,
                COUNT(*) FILTER (WHERE status='Em Producao')::int AS em_producao,
                COUNT(*) FILTER (WHERE status='Pedido Pronto')::int AS pedido_pronto,
                COUNT(*) FILTER (WHERE status='Aguardando Retirada')::int AS aguardando_retirada,
                COUNT(*) FILTER (WHERE status='Saiu Para Entrega')::int AS saiu_para_entrega,
                COUNT(*) FILTER (WHERE status='Entregue')::int AS entregues,
                COUNT(*) FILTER (WHERE status='Finalizado')::int AS finalizados,
                COUNT(*) FILTER (WHERE status='Cancelado')::int AS cancelados,
                COALESCE(SUM(valor_total) FILTER (WHERE status!='Cancelado'),0)::numeric(10,2) AS faturamento_total,
                COALESCE(SUM(valor_total) FILTER (WHERE status='Entregue'),0)::numeric(10,2) AS faturamento_entregue FROM s_pedidos`);
            const hoje = await pool.query(`SELECT COUNT(*)::int AS pedidos_hoje, COALESCE(SUM(valor_total),0)::numeric(10,2) AS faturamento_hoje FROM s_pedidos WHERE DATE(data_criacao)=CURRENT_DATE`);
            res.json({ success: true, stats: result.rows[0], hoje: hoje.rows[0] });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao buscar stats' });
        }
    });
    // ==================== GESTÃO DE USUÁRIOS ADMIN ====================
    app.get('/api/usuarios', authMiddleware, async (req, res) => {
        try {
            const result = await pool.query('SELECT id, nome, email, created_at FROM usuarios ORDER BY id');
            res.json({ success: true, data: result.rows });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao listar usuários' });
        }
    });

    app.post('/api/usuarios', authMiddleware, async (req, res) => {
        try {
            const { nome, email, senha } = req.body;
            if (!nome || !email || !senha) return res.status(400).json({ success: false, message: 'Nome, email e senha são obrigatórios' });
            if (String(senha).length < 4) return res.status(400).json({ success: false, message: 'A senha deve ter no mínimo 4 dígitos' });
            const existe = await pool.query('SELECT id FROM usuarios WHERE email = $1', [email]);
            if (existe.rows.length > 0) return res.status(400).json({ success: false, message: 'Este email já está cadastrado' });
            const senhaHash = await bcrypt.hash(senha, 10);
            const result = await pool.query(
                'INSERT INTO usuarios (nome, email, senha_hash) VALUES ($1,$2,$3) RETURNING id, nome, email, created_at',
                [nome, email, senhaHash]
            );
            res.status(201).json({ success: true, data: result.rows[0], message: 'Usuário criado com sucesso!' });
        } catch (err) {
            console.error('Erro ao criar usuário:', err);
            res.status(500).json({ success: false, message: 'Erro ao criar usuário' });
        }
    });

    app.put('/api/usuarios/:id', authMiddleware, async (req, res) => {
        try {
            const { nome, email, senha } = req.body;
            if (!nome || !email) return res.status(400).json({ success: false, message: 'Nome e email são obrigatórios' });
            const existe = await pool.query('SELECT id FROM usuarios WHERE email = $1 AND id != $2', [email, req.params.id]);
            if (existe.rows.length > 0) return res.status(400).json({ success: false, message: 'Este email já está em uso por outro usuário' });
            let query, params;
            if (senha) {
                if (String(senha).length < 4) return res.status(400).json({ success: false, message: 'A senha deve ter no mínimo 4 dígitos' });
                const senhaHash = await bcrypt.hash(senha, 10);
                query = 'UPDATE usuarios SET nome=$1, email=$2, senha_hash=$3 WHERE id=$4 RETURNING id, nome, email';
                params = [nome, email, senhaHash, req.params.id];
            } else {
                query = 'UPDATE usuarios SET nome=$1, email=$2 WHERE id=$3 RETURNING id, nome, email';
                params = [nome, email, req.params.id];
            }
            const result = await pool.query(query, params);
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Usuário não encontrado' });
            res.json({ success: true, data: result.rows[0], message: 'Usuário atualizado!' });
        } catch (err) {
            console.error('Erro ao atualizar usuário:', err);
            res.status(500).json({ success: false, message: 'Erro ao atualizar usuário' });
        }
    });

    app.delete('/api/usuarios/:id', authMiddleware, async (req, res) => {
        try {
            if (String(req.usuario.id) === String(req.params.id)) {
                return res.status(400).json({ success: false, message: 'Você não pode excluir seu próprio usuário' });
            }
            const total = await pool.query('SELECT COUNT(*)::int AS total FROM usuarios');
            if (total.rows[0].total <= 1) {
                return res.status(400).json({ success: false, message: 'Não é possível excluir o único usuário do sistema' });
            }
            const result = await pool.query('DELETE FROM usuarios WHERE id = $1 RETURNING id', [req.params.id]);
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Usuário não encontrado' });
            res.json({ success: true, message: 'Usuário removido' });
        } catch (err) {
            console.error('Erro ao remover usuário:', err);
            res.status(500).json({ success: false, message: 'Erro ao remover usuário' });
        }
    });
   app.post('/api/produtos', authMiddleware, async (req, res) => {
        try {
            const { name, description, category_id, is_active, display_order, imagem } = req.body;
            if (!name || !category_id) {
                return res.status(400).json({ success: false, message: 'Nome e categoria são obrigatórios' });
            }
            const result = await pool.query(
                'INSERT INTO s_products (name, description, category_id, is_active, display_order, imagem) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
                [name, description || '', category_id, is_active !== false, display_order || 0, imagem || null]
            );
            res.status(201).json({ success: true, data: result.rows[0] });
        } catch (err) {
            console.error('[produtos] ERRO no INSERT:', err.message);
            res.status(500).json({ success: false, message: 'Erro ao criar produto: ' + err.message });
        }
    });
     app.put('/api/produtos/:id', authMiddleware, async (req, res) => {
        try {
            const { name, description, category_id, is_active, display_order, imagem } = req.body;
            const result = await pool.query(
                'UPDATE s_products SET name=$1, description=$2, category_id=$3, is_active=$4, display_order=$5, imagem=$6 WHERE id=$7 RETURNING *',
                [name, description || '', category_id, is_active, display_order || 0, imagem || null, req.params.id]
            );
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Produto não encontrado' });
            res.json({ success: true, data: result.rows[0] });
        } catch (err) {
            console.error('[produtos] ERRO no UPDATE:', err.message);
            res.status(500).json({ success: false, message: 'Erro ao atualizar produto: ' + err.message });
        }
    });
    app.delete('/api/produtos/:id', authMiddleware, async (req, res) => {
        try {
            await pool.query('DELETE FROM s_product_prices WHERE product_id = $1', [req.params.id]);
            await pool.query('DELETE FROM s_products WHERE id = $1', [req.params.id]);
            res.json({ success: true, message: 'Produto removido' });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao remover produto' });
        }
    });
    // CRUD Preços (admin) — inclui bolo_kit
    app.post('/api/precos', authMiddleware, async (req, res) => {
        try {
            const { product_id, price_type, quantity, unit_label, label, price, opcoes, composicao, regras, regras_quantidades, bolo_kit } = req.body;
            if (!product_id) return res.status(400).json({ success: false, message: 'Produto não informado' });
            if (!label) return res.status(400).json({ success: false, message: 'Informe o rótulo do preço' });
            const precoNum = parseFloat(price);
            if (isNaN(precoNum) || precoNum <= 0) return res.status(400).json({ success: false, message: 'Informe um preço válido' });
            const qtdNum = (quantity === '' || quantity === null || quantity === undefined) ? null : parseFloat(quantity);
            const rq = typeof regras_quantidades === 'object' && regras_quantidades !== null
                ? JSON.stringify(regras_quantidades)
                : (regras_quantidades || null);
            console.log('[precos] INSERT recebido:', { product_id, label, price: precoNum, price_type, quantity: qtdNum });
            const result = await pool.query(
                'INSERT INTO s_product_prices (product_id, price_type, quantity, unit_label, label, price, opcoes, composicao, regras, regras_quantidades, bolo_kit) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',
                [product_id, price_type || '', qtdNum, unit_label || '', label, precoNum, opcoes || '', composicao || '', regras || '', rq, bolo_kit === true]
            );
            res.status(201).json({ success: true, data: result.rows[0] });
        } catch (err) {
            console.error('[precos] ERRO no INSERT:', err.message);
            res.status(500).json({ success: false, message: 'Erro ao criar preço: ' + err.message });
        }
    });
      app.put('/api/precos/:id', authMiddleware, async (req, res) => {
        try {
            const { price_type, quantity, unit_label, label, price, is_active, opcoes, composicao, regras, regras_quantidades, bolo_kit } = req.body;
            const precoNum = parseFloat(price);
            if (isNaN(precoNum) || precoNum <= 0) return res.status(400).json({ success: false, message: 'Informe um preço válido' });
            const qtdNum = (quantity === '' || quantity === null || quantity === undefined) ? null : parseFloat(quantity);
            const rq = typeof regras_quantidades === 'object' && regras_quantidades !== null
                ? JSON.stringify(regras_quantidades)
                : (regras_quantidades || null);
            console.log('[precos] UPDATE recebido:', { id: req.params.id, label, price: precoNum, quantity: qtdNum });
            const result = await pool.query(
                'UPDATE s_product_prices SET price_type=$1, quantity=$2, unit_label=$3, label=$4, price=$5, is_active=$6, opcoes=$7, composicao=$8, regras=$9, regras_quantidades=$10, bolo_kit=$11 WHERE id=$12 RETURNING *',
                [price_type || '', qtdNum, unit_label || '', label, precoNum, is_active !== false, opcoes || '', composicao || '', regras || '', rq, bolo_kit === true, req.params.id]
            );
            if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Preço não encontrado' });
            res.json({ success: true, data: result.rows[0] });
        } catch (err) {
            console.error('[precos] ERRO no UPDATE:', err.message);
            res.status(500).json({ success: false, message: 'Erro ao atualizar preço: ' + err.message });
        }
    });
    app.delete('/api/precos/:id', authMiddleware, async (req, res) => {
        try {
            await pool.query('DELETE FROM s_product_prices WHERE id = $1', [req.params.id]);
            res.json({ success: true, message: 'Preço removido' });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Erro ao remover preço' });
        }
    });
    // ==================== AUTORIZAÇÃO PELO CÓDIGO DA LOJA (ATENDENTE) ====================
const TENT_LOJA = new Map();
const MAX_TENT_LOJA = 8;
const JANELA_TENT_LOJA = 10 * 60 * 1000;

function ipRequisicao(req) {
    return String(req.headers['x-forwarded-for'] || req.ip || '')
        .split(',')[0].trim() || 'desconhecido';
}

function lojaBloqueada(ip) {
    const reg = TENT_LOJA.get(ip);
    if (!reg) return false;
    if (Date.now() - reg.inicio > JANELA_TENT_LOJA) {
        TENT_LOJA.delete(ip);
        return false;
    }
    return reg.total >= MAX_TENT_LOJA;
}

function registrarFalhaLoja(ip) {
    const agora = Date.now();
    let reg = TENT_LOJA.get(ip);
    if (!reg || agora - reg.inicio > JANELA_TENT_LOJA) {
        reg = { inicio: agora, total: 0 };
        TENT_LOJA.set(ip, reg);
    }
    reg.total += 1;
}

app.post('/api/pedidos/autorizar-atendente', (req, res) => {
    try {
        if (!CODIGO_ADMIN_PEDIDO) {
            return res.status(503).json({
                success: false,
                message: 'Código da loja não configurado. Defina CODIGO_ADMIN_PEDIDO e reinicie.'
            });
        }

        const ip = ipRequisicao(req);

        if (lojaBloqueada(ip)) {
            return res.status(429).json({
                success: false,
                message: 'Muitas tentativas. Aguarde alguns minutos.'
            });
        }

        const informado = String((req.body || {}).codigo || '').trim();
        if (!informado) {
            return res.status(400).json({ success: false, message: 'Informe o código da loja.' });
        }

        if (!codigosIguais(informado, CODIGO_ADMIN_PEDIDO)) {
            registrarFalhaLoja(ip);
            return res.status(401).json({ success: false, message: 'Código da loja incorreto.' });
        }

        TENT_LOJA.delete(ip);
        console.log('[atendente] Pedido autorizado. IP:', ip);

        // Autorização assinada: prova que o código da loja foi validado.
        // Vale por 15 minutos e não pode ser forjada pelo navegador.
        const autorizacao = jwt.sign(
            { tipo: 'atendente' },
            JWT_SECRET,
            { expiresIn: '15m' }
        );

        return res.json({
            success: true,
            autorizado: true,
            autorizacao: autorizacao,
            message: 'Pedido liberado pela loja.'
        });

    } catch (err) {
        console.error('Erro ao autorizar atendente:', err);
        res.status(500).json({ success: false, message: 'Erro ao autorizar' });
    }
});

console.log('[rotas] POST /api/pedidos/autorizar-atendente registrada');
    // ==================== PÁGINAS ====================
    app.get('/', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'index.html'));
    });
    app.get('/admin', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'admin.html'));
    });
    app.get('/confirmar.html', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'confirmar.html'));
    });
    app.get('*', (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'index.html'));
    });
        

    // ==================== INICIAR ====================
    async function start() {
        const connected = await testConnection();
        if (connected) {
            app.listen(PORT, '0.0.0.0', () => console.log(`Servidor rodando em http://0.0.0.0:${PORT}`));
        } else {
            console.error('Falha no banco');
            process.exit(1);
        }
    }
    start();
    module.exports = app;
