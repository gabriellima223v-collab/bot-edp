// Robô que tira a 2ª via simplificada da EDP (SP / ES) com Playwright
import { chromium } from 'playwright';

const URL_EDP = 'https://www.edponline.com.br/servicos-externos/segunda-via';

// Só roda uma busca por vez (o plano grátis do Render tem pouca memória)
let fila = Promise.resolve();
export function buscarContaEDP(dados) {
  const tarefa = fila.then(() => executar(dados));
  fila = tarefa.catch(() => {});
  return tarefa;
}

async function executar({ estado, documento, instalacao }) {
  const doc = String(documento).replace(/\D/g, '');
  const inst = String(instalacao).replace(/\D/g, '');
  const tipoDoc = doc.length > 11 ? 'CNPJ' : 'CPF';
  const nomeEstado = estado === 'ES' ? 'Espírito Santo' : 'São Paulo';

  const r = { ok: false, valor: null, vencimento: null, codigoBarras: null, pix: null, pdf: null, print: null, erro: null };

  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({
    acceptDownloads: true,
    locale: 'pt-BR',
    viewport: { width: 1280, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);

  try {
    await page.goto(URL_EDP, { waitUntil: 'networkidle', timeout: 60000 });
    await fecharCookies(page);

    if (await temCaptcha(page)) throw new Error('O site da EDP pediu captcha. Não dá para seguir automático.');

    await escolherOpcao(page, 'Estado', nomeEstado);
    await escolherOpcao(page, 'Documento', tipoDoc);

    // Campo da instalação
    const campoInst = await acharCampo(page, [/Instala/i, /Unidade Consumidora/i]);
    if (!campoInst) throw new Error('Não achei o campo "Instalação" no site da EDP.');

    // Campo do documento (CPF/CNPJ)
    let campoDoc = await acharCampo(page, [/^CPF/i, /^CNPJ/i, /N[uú]mero do documento/i, /CPF|CNPJ/i], campoInst);
    if (!campoDoc) campoDoc = await primeiroCampoVazioDiferente(page, campoInst);
    if (!campoDoc) throw new Error('Não achei o campo do CPF/CNPJ no site da EDP.');

    await digitar(campoDoc, doc);
    await digitar(campoInst, inst);

    await page.getByRole('button', { name: /Avan[cç]ar/i }).first().click();
    await page.waitForLoadState('networkidle', { timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(4000);

    if (await temCaptcha(page)) throw new Error('O site da EDP pediu captcha. Não dá para seguir automático.');

    const texto = await page.locator('body').innerText();
    const valores = await page.$$eval('input, textarea', els => els.map(e => e.value || '').join('\n'));
    const tudo = texto + '\n' + valores;

    const erroSite = tudo.match(/(n[aã]o (foi )?encontrad[ao][^\n]*|inv[aá]lid[ao][^\n]*|n[aã]o possui[^\n]*|n[aã]o h[aá] (contas|faturas|d[eé]bitos)[^\n]*|nenhum[ao]? (conta|fatura|d[eé]bito)[^\n]*)/i);

    r.valor = (tudo.match(/R\$\s*([\d.]+,\d{2})/) || [])[1] || null;
    r.vencimento = (tudo.match(/venc\w*[^\d]{0,40}(\d{2}\/\d{2}\/\d{4})/i) || tudo.match(/(\d{2}\/\d{2}\/\d{4})/) || [])[1] || null;
    r.pix = (tudo.match(/(000201[\s\S]{40,500}?6304[0-9A-Fa-f]{4})/) || [])[1]?.replace(/\s/g, '') || null;
    r.codigoBarras = acharCodigoBarras(tudo);

    r.pdf = await tentarBaixarPdf(page, context);
    r.print = await page.screenshot({ fullPage: true, type: 'png' });

    if (!r.valor && !r.codigoBarras && !r.pix && !r.pdf) {
      r.erro = erroSite ? erroSite[0].trim() : 'Não encontrei conta em aberto (veja o print).';
    } else {
      r.ok = true;
    }
  } catch (e) {
    r.erro = e.message;
    console.log('[EDP] erro na busca:', e.message, '| url:', page.url());
    try { console.log('[EDP] texto da página:', (await page.locator('body').innerText()).slice(0, 1500).replace(/\n+/g, ' | ')); } catch {}
    try { r.print = await page.screenshot({ fullPage: true, type: 'png' }); } catch {}
  } finally {
    await browser.close().catch(() => {});
  }
  return r;
}

// ---------- diagnóstico: mostra no log tudo que o site pede ----------
export async function diagnosticar() {
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
  const page = await context.newPage();
  const log = (...a) => console.log('[DIAG]', ...a);
  try {
    const resp = await page.goto(URL_EDP, { waitUntil: 'networkidle', timeout: 60000 });
    log('status', resp?.status(), 'url', page.url(), 'titulo', await page.title());
    await page.waitForTimeout(3000);
    const info = await page.evaluate(() => {
      const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const lbl = e => (e.labels?.[0]?.innerText || e.getAttribute('aria-label') || e.closest('label')?.innerText || '').trim().slice(0, 60);
      return {
        inputs: [...document.querySelectorAll('input,textarea')].map(e => ({ tag: e.tagName, type: e.type, name: e.name, id: e.id, ph: e.placeholder, label: lbl(e), fc: e.getAttribute('formcontrolname'), mask: e.getAttribute('mask') || e.getAttribute('data-mask'), vis: vis(e) })),
        selects: [...document.querySelectorAll('select')].map(e => ({ name: e.name, id: e.id, label: lbl(e), fc: e.getAttribute('formcontrolname'), opts: [...e.options].map(o => o.value + '=' + o.text), vis: vis(e) })),
        custom: [...document.querySelectorAll('[role=combobox],[role=listbox],mat-select,ng-select,.p-dropdown,.select,[class*=select]')].slice(0, 15).map(e => ({ tag: e.tagName, cls: e.className?.toString().slice(0, 80), txt: e.innerText?.slice(0, 60), vis: vis(e) })),
        radios: [...document.querySelectorAll('input[type=radio],input[type=checkbox]')].map(e => ({ name: e.name, value: e.value, label: lbl(e) })),
        botoes: [...document.querySelectorAll('button,a.btn,[role=button],input[type=submit]')].filter(vis).map(e => (e.innerText || e.value || '').trim().slice(0, 40)).filter(Boolean),
        iframes: [...document.querySelectorAll('iframe')].map(e => e.src.slice(0, 120)),
        texto: document.body.innerText.slice(0, 1500)
      };
    });
    log('INPUTS', JSON.stringify(info.inputs));
    log('SELECTS', JSON.stringify(info.selects));
    log('CUSTOM', JSON.stringify(info.custom));
    log('RADIOS', JSON.stringify(info.radios));
    log('BOTOES', JSON.stringify(info.botoes));
    log('IFRAMES', JSON.stringify(info.iframes));
    log('TEXTO', info.texto.replace(/\n+/g, ' | '));
    const form = await page.locator('form').first().innerHTML().catch(() => 'sem <form>');
    for (let i = 0; i < Math.min(form.length, 12000); i += 3000) log('FORM_HTML', i, form.slice(i, i + 3000));
  } catch (e) {
    log('ERRO', e.message);
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------- auxiliares ----------

async function fecharCookies(page) {
  for (const nome of [/Aceitar/i, /Concordo/i, /Entendi/i, /Prosseguir/i, /OK/i]) {
    const b = page.getByRole('button', { name: nome }).first();
    if (await b.isVisible().catch(() => false)) { await b.click().catch(() => {}); await page.waitForTimeout(500); }
  }
}

async function temCaptcha(page) {
  return (await page.locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"]').count()) > 0
    && await page.locator('iframe[src*="recaptcha"][src*="bframe"], iframe[src*="hcaptcha"]').first().isVisible().catch(() => false);
}

// Funciona com <select> normal e com caixas de seleção personalizadas
async function escolherOpcao(page, rotulo, opcao) {
  // 1) <select> nativo pelo rótulo
  const porLabel = page.getByLabel(rotulo, { exact: false }).first();
  if (await porLabel.count()) {
    const tag = await porLabel.evaluate(e => e.tagName).catch(() => '');
    if (tag === 'SELECT') { await porLabel.selectOption({ label: opcao }).catch(() => porLabel.selectOption(opcao)); return; }
  }
  // 2) Qualquer <select> que tenha essa opção
  const selects = page.locator('select');
  for (let i = 0; i < await selects.count(); i++) {
    const s = selects.nth(i);
    const tem = await s.locator('option', { hasText: opcao }).count();
    if (tem) { await s.selectOption({ label: opcao }).catch(() => {}); return; }
  }
  // 3) Seleção personalizada: clica no campo e depois na opção
  const caixa = page.locator(`xpath=//*[normalize-space(text())="${rotulo}"]/following::*[self::div or self::button or self::input][1]`).first();
  if (await caixa.count()) {
    await caixa.click().catch(() => {});
    await page.waitForTimeout(400);
    const op = page.getByRole('option', { name: opcao }).first();
    if (await op.count()) { await op.click(); return; }
    const txt = page.getByText(opcao, { exact: true }).last();
    if (await txt.isVisible().catch(() => false)) { await txt.click(); return; }
  }
  // Se for CPF (padrão) e não achou, segue mesmo assim
  if (opcao !== 'CPF') console.warn(`[EDP] Não consegui escolher "${opcao}" em "${rotulo}"`);
}

async function acharCampo(page, padroes, diferenteDe) {
  for (const p of padroes) {
    const tentativas = [page.getByLabel(p), page.getByPlaceholder(p)];
    for (const t of tentativas) {
      const n = await t.count();
      for (let i = 0; i < n; i++) {
        const el = t.nth(i);
        const tag = await el.evaluate(e => e.tagName).catch(() => '');
        if (tag !== 'INPUT' || !(await el.isVisible().catch(() => false))) continue;
        if (diferenteDe && await mesmoElemento(el, diferenteDe)) continue;
        return el;
      }
    }
  }
  return null;
}

async function primeiroCampoVazioDiferente(page, outro) {
  const inputs = page.locator('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit])');
  for (let i = 0; i < await inputs.count(); i++) {
    const el = inputs.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if (await mesmoElemento(el, outro)) continue;
    return el;
  }
  return null;
}

async function mesmoElemento(a, b) {
  const ha = await a.elementHandle(); const hb = await b.elementHandle();
  return ha && hb ? ha.evaluate((x, y) => x === y, hb) : false;
}

async function digitar(campo, valor) {
  await campo.click();
  await campo.fill('');
  await campo.pressSequentially(valor, { delay: 60 }); // digita devagar por causa das máscaras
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
      if (ev.tipo === 'download') {
        const caminho = await ev.d.path();
        const fs = await import('fs');
        return fs.readFileSync(caminho);
      }
      if (ev.tipo === 'popup') {
        await ev.p.waitForLoadState('load').catch(() => {});
        const url = ev.p.url();
        if (url.startsWith('http')) {
          const resp = await context.request.get(url);
          const tipo = resp.headers()['content-type'] || '';
          if (tipo.includes('pdf')) return await resp.body();
        }
        await ev.p.close().catch(() => {});
      }
    } catch { /* tenta o próximo botão */ }
  }
  return null;
}
