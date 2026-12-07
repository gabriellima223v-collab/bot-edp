// Robô que tira a 2ª via simplificada da EDP (SP / ES) com Playwright
// O robô preenche o formulário; o "Não sou um robô" é marcado pela PESSOA,
// numa tela ao vivo (link /captcha/:id) que repassa os toques dela para o navegador.
import fs from 'fs';
import crypto from 'crypto';
import { chromium } from 'playwright';

const URL_EDP = 'https://www.edponline.com.br/servicos-externos/segunda-via';
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const VIEW = { width: 400, height: 760 };
const ESPERA_HUMANO_MS = 5 * 60 * 1000;
const log = (...a) => console.log('[EDP]', ...a);

// ---------- sessões de confirmação humana ----------
const sessoes = new Map(); // id -> { page, status: 'aguardando'|'ok'|'expirou'|'erro', criado }

export function statusSessao(id) { return sessoes.get(id)?.status || 'inexistente'; }

export async function telaSessao(id) {
  const s = sessoes.get(id);
  if (!s || s.status !== 'aguardando') return null;
  return s.page.screenshot({ type: 'jpeg', quality: 70 });
}

export async function cliqueSessao(id, xr, yr) {
  const s = sessoes.get(id);
  if (!s || s.status !== 'aguardando') return false;
  const x = Math.max(0, Math.min(1, Number(xr))) * VIEW.width;
  const y = Math.max(0, Math.min(1, Number(yr))) * VIEW.height;
  await s.page.mouse.click(x, y);
  return true;
}

export async function rolarSessao(id, dy) {
  const s = sessoes.get(id);
  if (!s || s.status !== 'aguardando') return false;
  await s.page.mouse.wheel(0, Number(dy) || 0);
  return true;
}

// ---------- fila: uma busca por vez (pouca memória no Render grátis) ----------
let fila = Promise.resolve();
export function buscarContaEDP(dados, aoPrecisarHumano) {
  const tarefa = fila.then(() => executar(dados, aoPrecisarHumano));
  fila = tarefa.catch(() => {});
  return tarefa;
}

async function executar({ estado, documento, instalacao }, aoPrecisarHumano) {
  const doc = String(documento).replace(/\D/g, '');
  const inst = String(instalacao).replace(/\D/g, '');
  const ehCnpj = doc.length > 11;
  const r = { ok: false, valor: null, vencimento: null, codigoBarras: null, pix: null, pdf: null, print: null, erro: null };

  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({
    acceptDownloads: true, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo',
    viewport: VIEW, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: UA
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  let idSessao = null;

  try {
    await page.goto(URL_EDP, { waitUntil: 'networkidle', timeout: 60000 });
    await fecharAvisos(page);

    await marcarRadio(page, 'Empresa', estado === 'ES' ? '2' : '1');
    await marcarRadio(page, 'Documento', ehCnpj ? 'CNPJ' : 'CPF');
    await page.waitForTimeout(500);
    await digitar(page.locator(ehCnpj ? '#Cnpj' : '#Cpf'), doc);
    await digitar(page.locator('#InstalacaoOuUnidadeConsumidora'), inst);
    log('formulário preenchido', estado, ehCnpj ? 'CNPJ' : 'CPF', inst);

    // O site usa reCAPTCHA invisível: normalmente passa sozinho ao clicar em "Avançar".
    // Só se o Google abrir o desafio de imagens é que a pessoa resolve pelo link ao vivo.
    const srcCap = await page.locator('iframe[src*="recaptcha"][src*="anchor"]').first().getAttribute('src').catch(() => '') || '';
    const invisivel = !srcCap || srcCap.includes('size=invisible');
    log('recaptcha:', srcCap ? (invisivel ? 'invisível' : 'caixinha') : 'nenhum');

    const pedirHumano = async () => {
      if (idSessao) return;
      idSessao = crypto.randomBytes(16).toString('hex');
      sessoes.set(idSessao, { page, status: 'aguardando', criado: Date.now() });
      if (aoPrecisarHumano) await aoPrecisarHumano(idSessao);
      log('aguardando a pessoa resolver o desafio', idSessao.slice(0, 6));
    };
    const temToken = () => page.evaluate(() => [...document.querySelectorAll('[name="g-recaptcha-response"]')].some(e => (e.value || '').length > 20)).catch(() => false);
    const desafioAberto = () => page.evaluate(() => {
      const f = [...document.querySelectorAll('iframe[src*="recaptcha"][src*="bframe"]')].find(x => x.getBoundingClientRect().height > 100);
      if (!f) return false;
      let el = f; while (el) { const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false; el = el.parentElement; }
      return true;
    }).catch(() => false);

    // Caixinha visível "Não sou um robô": quem marca é a pessoa
    if (!invisivel) {
      await page.locator('iframe[src*="recaptcha"][src*="anchor"]').first().evaluate(e => e.scrollIntoView({ block: 'center' }));
      await pedirHumano();
      const fim = Date.now() + ESPERA_HUMANO_MS;
      while (Date.now() < fim && !(await temToken())) await page.waitForTimeout(1000);
      if (!(await temToken())) { sessoes.get(idSessao).status = 'expirou'; throw new Error('Ninguém confirmou o "Não sou um robô" em 5 minutos.'); }
      sessoes.get(idSessao).status = 'ok';
    }

    const urlAntes = page.url();
    await page.getByRole('button', { name: /Avan[cç]ar/i }).first().click();

    // Espera o resultado; se aparecer o desafio de imagens, manda o link para a pessoa
    const fim = Date.now() + ESPERA_HUMANO_MS;
    let estavel = 0;
    while (Date.now() < fim) {
      await page.waitForTimeout(1000);
      if (await desafioAberto()) { await pedirHumano(); estavel = 0; continue; }
      if (idSessao && sessoes.get(idSessao).status === 'aguardando') sessoes.get(idSessao).status = 'ok';
      if (page.url() !== urlAntes) break;
      const temResultado = await page.locator('text=/R\\$\\s*\\d|c[oó]digo de barras|n[aã]o (foi )?encontrad|inv[aá]lid/i').first().isVisible().catch(() => false);
      if (temResultado) break;
      if (++estavel >= 15 && !idSessao) break; // 15s sem desafio nem resultado
    }
    if (idSessao && sessoes.get(idSessao).status === 'aguardando') { sessoes.get(idSessao).status = 'expirou'; throw new Error('O desafio do Google não foi resolvido em 5 minutos.'); }
    await page.waitForLoadState('networkidle', { timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(3000);
    log('após avançar, url:', page.url());

    const erroCampo = (await page.locator('.field-validation-error, .validation-summary-errors, .alert-danger').allInnerTexts().catch(() => []))
      .map(t => t.trim()).filter(Boolean).join(' ');
    const texto = await page.locator('body').innerText();
    log('texto da página:', texto.slice(0, 1200).replace(/\n+/g, ' | '));
    const valores = await page.$$eval('input, textarea', els => els.map(e => e.value || '').join('\n'));
    const tudo = texto + '\n' + valores;

    r.valor = (tudo.match(/R\$\s*([\d.]+,\d{2})/) || [])[1] || null;
    r.vencimento = (tudo.match(/venc\w*[^\d]{0,40}(\d{2}\/\d{2}\/\d{4})/i) || [])[1] || null;
    r.pix = (tudo.match(/(000201[\s\S]{40,500}?6304[0-9A-Fa-f]{4})/) || [])[1]?.replace(/\s/g, '') || null;
    r.codigoBarras = acharCodigoBarras(tudo);
    r.pdf = await tentarBaixarPdf(page, context);
    r.print = await page.screenshot({ fullPage: true, type: 'png' });

    if (r.valor || r.codigoBarras || r.pix || r.pdf) r.ok = true;
    else {
      const msg = tudo.match(/(n[aã]o (foi )?encontrad[ao][^\n]*|inv[aá]lid[ao][^\n]*|n[aã]o possui[^\n]*|n[aã]o h[aá] [^\n]*|sem d[eé]bitos[^\n]*)/i);
      r.erro = erroCampo || (msg ? msg[0].trim() : 'Não encontrei conta em aberto (veja o print).');
    }
  } catch (e) {
    r.erro = e.message;
    log('erro na busca:', e.message, '| url:', page.url());
    try { r.print = await page.screenshot({ fullPage: true, type: 'png' }); } catch {}
  } finally {
    if (idSessao && sessoes.get(idSessao)?.status === 'aguardando') sessoes.get(idSessao).status = 'erro';
    if (idSessao) setTimeout(() => sessoes.delete(idSessao), 10 * 60 * 1000);
    await browser.close().catch(() => {});
  }
  return r;
}

// ---------- auxiliares ----------
async function fecharAvisos(page) {
  // 1º aceitar cookies, 2º "Entendi" do aviso de páginas falsas
  for (const nome of [/Aceitar/i, /Concordo/i, /Permitir/i, /^Entendi$/i]) {
    for (let tent = 0; tent < 3; tent++) {
      const alvo = page.getByRole('button', { name: nome }).or(page.getByRole('link', { name: nome })).or(page.getByText(nome)).first();
      if (await alvo.isVisible().catch(() => false)) {
        await alvo.click().catch(() => {});
        log('cliquei em', String(nome));
        await page.waitForTimeout(700);
        break;
      }
      await page.waitForTimeout(700);
    }
  }
}

// Os rádios da EDP ficam escondidos (estilizados): clica no rótulo e garante o check
async function marcarRadio(page, nome, valor) {
  const radio = page.locator(`input[type=radio][name="${nome}"][value="${valor}"]`).first();
  const id = await radio.getAttribute('id').catch(() => null);
  if (id) await page.locator(`label[for="${id}"]`).first().click({ timeout: 5000 }).catch(() => {});
  if (!(await radio.isChecked().catch(() => false))) await radio.check({ force: true }).catch(() => {});
}

async function digitar(campo, valor) {
  await campo.waitFor({ state: 'visible', timeout: 10000 });
  await campo.click();
  await campo.fill('');
  await campo.pressSequentially(valor, { delay: 70 });
}

function acharCodigoBarras(texto) {
  const candidatos = texto.match(/\d[\d .\-]{44,70}\d/g) || [];
  for (const c of candidatos) {
    const d = c.replace(/\D/g, '');
    if (d.length === 47 || d.length === 48) return d;
  }
  return null;
}

async function tentarBaixarPdf(page, context) {
  const nomes = [/Baixar/i, /Download/i, /Visualizar/i, /Imprimir/i, /PDF/i, /2.? via/i, /Ver conta/i];
  for (const nome of nomes) {
    const alvo = page.getByRole('button', { name: nome }).or(page.getByRole('link', { name: nome })).first();
    if (!(await alvo.isVisible().catch(() => false))) continue;
    try {
      const [ev] = await Promise.all([
        Promise.race([
          page.waitForEvent('download', { timeout: 20000 }).then(d => ({ tipo: 'download', d })),
          context.waitForEvent('page', { timeout: 20000 }).then(p => ({ tipo: 'popup', p }))
        ]),
        alvo.click()
      ]);
      if (ev.tipo === 'download') return fs.readFileSync(await ev.d.path());
      if (ev.tipo === 'popup') {
        await ev.p.waitForLoadState('load').catch(() => {});
        const url = ev.p.url();
        if (url.startsWith('http')) {
          const resp = await context.request.get(url);
          if ((resp.headers()['content-type'] || '').includes('pdf')) return await resp.body();
        }
        await ev.p.close().catch(() => {});
      }
    } catch { /* tenta o próximo botão */ }
  }
  return null;
}
