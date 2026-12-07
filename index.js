// Bot EDP: painel web + bot de WhatsApp que tira a 2ª via da conta de luz
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from 'baileys';
import { buscarContaEDP, telaSessao, cliqueSessao, rolarSessao, statusSessao } from './edp.js';

const PORT = process.env.PORT || 3000;
const SENHA = process.env.PAINEL_SENHA || 'troque-essa-senha';
const PERMITIDOS = (process.env.NUMEROS_PERMITIDOS || '').split(',').map(n => n.replace(/\D/g, '')).filter(Boolean);
const PASTA_DADOS = process.env.PASTA_DADOS || './data';
const PASTA_AUTH = path.join(PASTA_DADOS, 'auth');
const ARQ_DB = path.join(PASTA_DADOS, 'db.json');
fs.mkdirSync(PASTA_DADOS, { recursive: true });

// ================= BANCO (arquivo JSON) =================
function lerDB() {
  try { return JSON.parse(fs.readFileSync(ARQ_DB, 'utf8')); }
  catch { return { contas: [], historico: [], contatos: [] }; }
}
function lerDBCompleto() { const db = lerDB(); db.contatos ||= []; db.contas ||= []; db.historico ||= []; return db; }

// Compara números BR ignorando 55 e o 9º dígito (DDD + 8 últimos)
function chaveNumero(n) {
  let d = String(n || '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  return d.length >= 10 ? d.slice(0, 2) + d.slice(-8) : d;
}
function contatoAutorizado(numero) {
  const k = chaveNumero(numero);
  const lista = [...lerDBCompleto().contatos.map(c => c.numero), ...PERMITIDOS];
  return lista.find(n => chaveNumero(n) === k) ? lerDBCompleto().contatos.find(c => chaveNumero(c.numero) === k) || { nome: '' } : null;
}
function salvarDB(db) { fs.writeFileSync(ARQ_DB, JSON.stringify(db, null, 2)); }
function novoId() { return crypto.randomBytes(5).toString('hex'); }
function mascarar(doc) { const d = String(doc); return d.length > 4 ? '*'.repeat(d.length - 4) + d.slice(-4) : d; }

function registrarHistorico(origem, dados, r) {
  const db = lerDB();
  db.historico.unshift({
    id: novoId(), data: new Date().toISOString(), origem,
    estado: dados.estado, instalacao: dados.instalacao, documento: mascarar(dados.documento),
    ok: r.ok, valor: r.valor, vencimento: r.vencimento, erro: r.erro
  });
  db.historico = db.historico.slice(0, 100);
  salvarDB(db);
}

// ================= WHATSAPP =================
let sock = null;
let statusWhats = 'desconectado';
let qrAtual = null;
let meuNumero = null;
const conversas = new Map(); // jid -> { etapa, dados }

async function iniciarWhats() {
  const { state, saveCreds } = await useMultiFileAuthState(PASTA_AUTH);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch {}

  sock = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: 'silent' }),
    browser: ['Bot EDP', 'Chrome', '1.0'],
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) { qrAtual = await QRCode.toDataURL(qr); statusWhats = 'aguardando_qr'; }
    if (connection === 'open') {
      statusWhats = 'conectado'; qrAtual = null;
      meuNumero = sock.user?.id?.split(':')[0]?.split('@')[0] || null;
      console.log('[WhatsApp] conectado', meuNumero);
    }
    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      statusWhats = 'desconectado';
      if (codigo === DisconnectReason.loggedOut) {
        fs.rmSync(PASTA_AUTH, { recursive: true, force: true });
      }
      setTimeout(iniciarWhats, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try { await tratarMensagem(m); } catch (e) { console.error('[Bot] erro', e); }
    }
  });
}

function textoDa(m) {
  const msg = m.message || {};
  return (msg.conversation || msg.extendedTextMessage?.text ||
    msg.ephemeralMessage?.message?.extendedTextMessage?.text ||
    msg.ephemeralMessage?.message?.conversation || '').trim();
}

async function enviar(jid, conteudo) { return sock.sendMessage(jid, conteudo); }
const txt = (jid, t) => enviar(jid, { text: t });

async function jidDoNumero(numero) {
  let n = String(numero).replace(/\D/g, '');
  if (n.length <= 11) n = '55' + n;
  const res = await sock.onWhatsApp(n).catch(() => []);
  return res?.[0]?.exists ? res[0].jid : `${n}@s.whatsapp.net`;
}

const MENU = `⚡ *2ª via EDP*\n\n1️⃣ Buscar uma conta\n2️⃣ Minhas contas salvas\n0️⃣ Sair\n\n_Responda com o número._`;
const GATILHOS = /^(conta|contas|edp|luz|2.?via|segunda via|menu|oi|ol[aá])\b/i;

async function tratarMensagem(m) {
  const jid = m.key.remoteJid;
  if (!jid || m.key.fromMe || jid.endsWith('@g.us') || jid === 'status@broadcast') return;
  const texto = textoDa(m);
  if (!texto) return;

  // Descobre o telefone real (no WhatsApp novo o chat pode vir como @lid)
  const origem = [m.key.remoteJidAlt, m.key.senderPn, m.key.participantPn, jid].find(x => x && x.includes('@s.whatsapp.net')) || '';
  const numero = origem.split('@')[0].replace(/\D/g, '');
  const contato = numero ? contatoAutorizado(numero) : null;
  if (!contato) { console.log('[Bot] ignorado:', numero || jid); return; }

  let c = conversas.get(jid);
  // Contato autorizado: qualquer mensagem abre o menu
  if (!c) {
    c = { etapa: 'menu', dados: {} };
    conversas.set(jid, c);
    return txt(jid, (contato.nome ? `Olá, ${contato.nome.split(' ')[0]}! 👋\n\n` : '') + MENU);
  }

  if (/^(0|sair|cancelar)$/i.test(texto)) { conversas.delete(jid); return txt(jid, 'Ok, encerrei. Mande *conta* quando precisar. 👋'); }
  if (/^menu$/i.test(texto)) { c.etapa = 'menu'; c.dados = {}; return txt(jid, MENU); }

  const db = lerDB();
  const minhas = db.contas.filter(x => x.donoJid === jid);

  switch (c.etapa) {
    case 'menu':
      if (texto === '1') { c.etapa = 'estado'; return txt(jid, 'Qual estado da instalação?\n\n1️⃣ São Paulo\n2️⃣ Espírito Santo'); }
      if (texto === '2') {
        if (!minhas.length) return txt(jid, 'Você ainda não tem contas salvas. Responda *1* para buscar uma.');
        c.etapa = 'escolher_salva';
        return txt(jid, 'Qual conta?\n\n' + minhas.map((x, i) => `${i + 1}️⃣ ${x.apelido} (inst. ${x.instalacao})`).join('\n') + '\n\nOu *T* para buscar todas.');
      }
      return txt(jid, MENU);

    case 'estado':
      if (texto === '1' || /paulo|sp/i.test(texto)) c.dados.estado = 'SP';
      else if (texto === '2' || /esp[ií]rito|es/i.test(texto)) c.dados.estado = 'ES';
      else return txt(jid, 'Responda *1* (São Paulo) ou *2* (Espírito Santo).');
      c.etapa = 'documento';
      return txt(jid, 'Mande o *CPF ou CNPJ do titular* da conta (só números).');

    case 'documento': {
      const d = texto.replace(/\D/g, '');
      if (d.length !== 11 && d.length !== 14) return txt(jid, 'CPF tem 11 números e CNPJ tem 14. Manda de novo, por favor.');
      c.dados.documento = d; c.etapa = 'instalacao';
      return txt(jid, 'Agora o *número da instalação* (fica no alto da conta de luz).');
    }

    case 'instalacao': {
      const d = texto.replace(/\D/g, '');
      if (d.length < 5) return txt(jid, 'Número da instalação inválido. Manda de novo.');
      c.dados.instalacao = d; c.etapa = 'confirmar';
      return txt(jid, `Confere?\n\n📍 ${c.dados.estado === 'SP' ? 'São Paulo' : 'Espírito Santo'}\n🪪 ${mascarar(c.dados.documento)}\n🏠 Instalação ${d}\n\n1️⃣ Sim, buscar\n2️⃣ Corrigir`);
    }

    case 'confirmar':
      if (texto === '2') { c.etapa = 'estado'; c.dados = {}; return txt(jid, 'Vamos de novo. Qual estado?\n\n1️⃣ São Paulo\n2️⃣ Espírito Santo'); }
      if (texto !== '1') return txt(jid, 'Responda *1* para buscar ou *2* para corrigir.');
      await buscarEEnviar(jid, c.dados, 'whatsapp');
      if (!minhas.some(x => x.instalacao === c.dados.instalacao)) {
        c.etapa = 'salvar';
        return txt(jid, 'Quer salvar esses dados para a próxima vez?\n\n1️⃣ Sim\n2️⃣ Não');
      }
      conversas.delete(jid); return;

    case 'salvar':
      if (texto === '1') { c.etapa = 'apelido'; return txt(jid, 'Qual nome para essa conta? (ex: Casa, Mãe, Loja)'); }
      conversas.delete(jid); return txt(jid, 'Beleza! Mande *conta* quando precisar. 👋');

    case 'apelido': {
      const db2 = lerDB();
      db2.contas.push({ id: novoId(), apelido: texto.slice(0, 30), ...c.dados, donoJid: jid, criadoEm: new Date().toISOString() });
      salvarDB(db2);
      conversas.delete(jid);
      return txt(jid, `Salvo como *${texto.slice(0, 30)}* ✅\nNa próxima é só mandar *conta* e escolher *2*.`);
    }

    case 'escolher_salva': {
      let alvo = [];
      if (/^t$/i.test(texto)) alvo = minhas;
      else { const i = parseInt(texto, 10) - 1; if (minhas[i]) alvo = [minhas[i]]; }
      if (!alvo.length) return txt(jid, 'Opção inválida. Responda com o número da conta ou *T*.');
      conversas.delete(jid);
      for (const conta of alvo) await buscarEEnviar(jid, conta, 'whatsapp', conta.apelido);
      return;
    }
  }
}

async function buscarEEnviar(jid, dados, origem, apelido) {
  await txt(jid, `🔎 Buscando ${apelido ? `*${apelido}*` : 'a conta'} no site da EDP...`);
  const r = await buscarContaEDP(dados, id => txt(jid,
    `🔒 A EDP pede para confirmar que você não é um robô.\n\n👉 Abra o link, toque em *"Não sou um robô"* (e resolva as imagens, se aparecer):\n${linkCaptcha(id)}\n\n_Você tem 5 minutos. Depois disso eu continuo sozinho._`));
  registrarHistorico(origem, dados, r);
  await mandarResultado(jid, r, dados, apelido);
  return r;
}

async function mandarResultado(jid, r, dados, apelido) {
  const titulo = apelido ? `*${apelido}* — inst. ${dados.instalacao}` : `Instalação ${dados.instalacao}`;
  if (!r.ok) {
    await txt(jid, `⚠️ ${titulo}\n\nNão consegui pegar a conta: ${r.erro}`);
    if (r.print) await enviar(jid, { image: r.print, caption: 'Print do site da EDP' });
    return;
  }
  let resumo = `✅ ${titulo}\n`;
  if (r.valor) resumo += `\n💰 Valor: *R$ ${r.valor}*`;
  if (r.vencimento) resumo += `\n📅 Vencimento: *${r.vencimento}*`;
  await txt(jid, resumo);
  if (r.pdf) await enviar(jid, { document: r.pdf, mimetype: 'application/pdf', fileName: `conta-edp-${dados.instalacao}.pdf` });
  else if (r.print) await enviar(jid, { image: r.print, caption: 'Conta (print do site da EDP)' });
  if (r.codigoBarras) { await txt(jid, '🔢 Código de barras:'); await txt(jid, r.codigoBarras); }
  if (r.pix) { await txt(jid, '📲 Pix copia e cola:'); await txt(jid, r.pix); }
}

// ================= PAINEL WEB =================
const app = express();
app.use(express.json({ limit: '1mb' }));

const tokenValido = crypto.createHmac('sha256', SENHA).update('painel-edp').digest('hex');
function lerCookie(req, nome) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(nome + '='));
  return c ? decodeURIComponent(c.split('=')[1]) : null;
}
function exigirLogin(req, res, next) {
  if (lerCookie(req, 'edp_sessao') === tokenValido) return next();
  res.status(401).json({ erro: 'Faça login' });
}

app.get('/ping', (req, res) => res.send('ok'));

app.post('/api/login', (req, res) => {
  if ((req.body?.senha || '') !== SENHA) return res.status(401).json({ erro: 'Senha errada' });
  res.setHeader('Set-Cookie', `edp_sessao=${tokenValido}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'edp_sessao=; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/status', exigirLogin, (req, res) => {
  res.json({ whats: statusWhats, qr: qrAtual, numero: meuNumero });
});

app.post('/api/whats/desconectar', exigirLogin, async (req, res) => {
  try { await sock?.logout(); } catch {}
  fs.rmSync(PASTA_AUTH, { recursive: true, force: true });
  statusWhats = 'desconectado';
  res.json({ ok: true });
});

function respostaBusca(r) {
  return {
    ok: r.ok, erro: r.erro, valor: r.valor, vencimento: r.vencimento, codigoBarras: r.codigoBarras, pix: r.pix,
    pdf: r.pdf ? Buffer.from(r.pdf).toString('base64') : null,
    print: r.print ? Buffer.from(r.print).toString('base64') : null
  };
}

const URL_PUBLICA = (process.env.RENDER_EXTERNAL_URL || process.env.URL_PUBLICA || '').replace(/\/$/, '');
const linkCaptcha = id => `${URL_PUBLICA}/captcha/${id}`;

// Buscas do painel rodam em segundo plano (pode precisar da confirmação humana)
const jobs = new Map(); // id -> { status: 'rodando'|'captcha'|'pronto', captcha, resultado }
function iniciarJobPainel(dados, enviarPara, apelido) {
  const id = novoId();
  const job = { status: 'rodando', captcha: null, resultado: null };
  jobs.set(id, job);
  (async () => {
    try {
      const r = await buscarContaEDP(dados, idCap => { job.status = 'captcha'; job.captcha = idCap; });
      registrarHistorico('painel', dados, r);
      let enviado = null;
      if (enviarPara && statusWhats === 'conectado') {
        const jid = await jidDoNumero(enviarPara);
        await mandarResultado(jid, r, dados, apelido);
        enviado = enviarPara;
      }
      job.resultado = { ...respostaBusca(r), enviado };
    } catch (e) { job.resultado = { ok: false, erro: e.message }; }
    job.status = 'pronto';
    setTimeout(() => jobs.delete(id), 30 * 60 * 1000);
  })();
  return id;
}

app.get('/api/job/:id', exigirLogin, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) return res.status(404).json({ erro: 'Busca não encontrada' });
  res.json({ status: j.status, captcha: j.captcha, resultado: j.resultado });
});

app.post('/api/buscar', exigirLogin, (req, res) => {
  const { estado, documento, instalacao, enviarPara, salvar, apelido } = req.body || {};
  const doc = String(documento || '').replace(/\D/g, '');
  const inst = String(instalacao || '').replace(/\D/g, '');
  if (!['SP', 'ES'].includes(estado) || ![11, 14].includes(doc.length) || inst.length < 5)
    return res.status(400).json({ erro: 'Confira estado, CPF/CNPJ e instalação.' });
  const dados = { estado, documento: doc, instalacao: inst };
  if (salvar) {
    const db = lerDB();
    if (!db.contas.some(x => x.instalacao === inst && !x.donoJid))
      db.contas.push({ id: novoId(), apelido: (apelido || `Inst. ${inst}`).slice(0, 30), ...dados, enviarPara: enviarPara || '', criadoEm: new Date().toISOString() });
    salvarDB(db);
  }
  res.json({ job: iniciarJobPainel(dados, enviarPara, apelido) });
});

app.get('/api/contas', exigirLogin, (req, res) => {
  res.json(lerDB().contas.map(c => ({ ...c, documento: mascarar(c.documento), origem: c.donoJid ? 'WhatsApp ' + c.donoJid.split('@')[0] : 'Painel' })));
});

app.post('/api/contas/:id/buscar', exigirLogin, (req, res) => {
  const conta = lerDB().contas.find(c => c.id === req.params.id);
  if (!conta) return res.status(404).json({ erro: 'Conta não encontrada' });
  const enviarPara = req.body?.enviarPara ?? conta.enviarPara;
  res.json({ job: iniciarJobPainel(conta, enviarPara, conta.apelido) });
});

app.delete('/api/contas/:id', exigirLogin, (req, res) => {
  const db = lerDB();
  db.contas = db.contas.filter(c => c.id !== req.params.id);
  salvarDB(db);
  res.json({ ok: true });
});

// ---- contatos autorizados ----
app.get('/api/contatos', exigirLogin, (req, res) => res.json(lerDBCompleto().contatos));
app.post('/api/contatos', exigirLogin, (req, res) => {
  const nome = String(req.body?.nome || '').trim().slice(0, 40);
  let numero = String(req.body?.numero || '').replace(/\D/g, '');
  if (numero.length === 10 || numero.length === 11) numero = '55' + numero;
  if (numero.length < 12) return res.status(400).json({ erro: 'Número inválido. Use DDD + número.' });
  const db = lerDBCompleto();
  if (db.contatos.some(c => chaveNumero(c.numero) === chaveNumero(numero))) return res.status(400).json({ erro: 'Esse número já está na lista.' });
  db.contatos.push({ id: novoId(), nome, numero, criadoEm: new Date().toISOString() });
  salvarDB(db);
  res.json({ ok: true });
});
app.delete('/api/contatos/:id', exigirLogin, (req, res) => {
  const db = lerDBCompleto();
  db.contatos = db.contatos.filter(c => c.id !== req.params.id);
  salvarDB(db);
  res.json({ ok: true });
});

app.get('/api/historico', exigirLogin, (req, res) => res.json(lerDB().historico));

// ---- tela ao vivo para a pessoa marcar o "Não sou um robô" ----
const idValido = id => /^[a-f0-9]{32}$/.test(id);
app.get('/captcha/:id', (req, res) => {
  if (!idValido(req.params.id)) return res.status(404).send('Link inválido');
  res.sendFile(path.join(process.cwd(), 'public', 'captcha.html'));
});
app.get('/captcha/:id/status', (req, res) => res.json({ status: idValido(req.params.id) ? statusSessao(req.params.id) : 'inexistente' }));
app.get('/captcha/:id/tela', async (req, res) => {
  const img = idValido(req.params.id) ? await telaSessao(req.params.id).catch(() => null) : null;
  if (!img) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('jpeg').send(img);
});
app.post('/captcha/:id/clique', async (req, res) => {
  const ok = idValido(req.params.id) && await cliqueSessao(req.params.id, req.body?.x, req.body?.y).catch(() => false);
  res.json({ ok });
});
app.post('/captcha/:id/rolar', async (req, res) => {
  const ok = idValido(req.params.id) && await rolarSessao(req.params.id, req.body?.dy).catch(() => false);
  res.json({ ok });
});

app.use(express.static(path.join(process.cwd(), 'public')));

app.listen(PORT, () => console.log(`[Painel] rodando na porta ${PORT}`));
iniciarWhats().catch(e => console.error('[WhatsApp] falha ao iniciar', e));
