/**
 * Atualiza o dashboard de vendas da rede Óticas Diniz a partir do BI Dataweb.
 *
 * Roda no GitHub Actions (sem interface gráfica). Substitui a automação que
 * antes rodava no PC do usuário via Claude.
 *
 * Variáveis de ambiente obrigatórias:
 *   DW_EMAIL  - e-mail de login no BI Dataweb
 *   DW_SENHA  - senha de login no BI Dataweb
 *
 * O que ele NUNCA altera: o array storeMeta (metas e devoluções são
 * informadas manualmente pelo dono) e a senha "2008" do dashboard.
 */

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { gravarRespostas, gravarVendedores, lerMetas, textosDoGrafico, vendasNaTela, atendimentosNaTela } from './vendedores.mjs';

const TZ = 'America/Sao_Paulo';
const BI_URL = 'https://bi.dataweb.com.br/database/0/dashboard/view?id=Faturometro';
// O link direto acima é redirecionado de volta para a lista quando a sessão
// acabou de ser criada. Por isso entramos pela lista e clicamos em Visualizar.
const LISTA_URL = 'https://bi.dataweb.com.br/database/0';
const NOME_DASHBOARD = 'Faturometro'; // como aparece na lista (sem acento)
const ARQUIVO = path.resolve('index.html');
const LOJAS = ['Loja 01', 'Loja 02', 'Loja 03', 'Loja 04', 'Loja 05', 'Loja 06', 'Loja 07'];

const log = (...a) => console.log('[dashboard]', ...a);

const WORKER = 'https://dashboard-diniz-agendador.felipekayann.workers.dev';

/** Le o MONTH_BASE que esta gravado no proprio index.html. */
function lerMonthBase(html) {
  const bloco = (html.match(/const MONTH_BASE = \{[\s\S]*?\n\};/) || [''])[0];
  const out = {};
  const re = /"(Loja \d{2})":\s*\{total:\s*([\d.]+),\s*atend:\s*(\d+)\}/g;
  let m;
  while ((m = re.exec(bloco)) !== null) {
    out[m[1]] = { total: parseFloat(m[2]), atend: parseInt(m[3], 10) };
  }
  return out;
}

/** Le o PREV_PERIOD que esta gravado no proprio index.html. */
function lerPrevPeriod(html) {
  const bloco = (html.match(/const PREV_PERIOD = \{[\s\S]*?\n\};/) || [''])[0];
  const stores = {};
  const re = /"(Loja \d{2})":\s*([\d.]+)/g;
  let m;
  while ((m = re.exec(bloco)) !== null) stores[m[1]] = parseFloat(m[2]);
  return {
    label: (bloco.match(/label:\s*"([^"]*)"/) || [])[1] || '',
    total: parseFloat((bloco.match(/total:\s*([\d.]+)/) || [])[1] || '0'),
    atend: parseInt((bloco.match(/atend:\s*(\d+)/) || [])[1] || '0', 10),
    stores: stores,
  };
}

/**
 * Espelha os numeros no cofre do Cloudflare. De proposito NAO derruba a
 * execucao se falhar: o dashboard continua funcionando pelo proprio arquivo.
 */
async function enviarAoCofre(dados) {
  if (!process.env.TOKEN_AUTOMACAO) {
    log('TOKEN_AUTOMACAO ausente - pulando o envio ao cofre');
    return;
  }
  try {
    const r = await fetch(WORKER + '/vendas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ token: process.env.TOKEN_AUTOMACAO }, dados)),
    });
    log('cofre:', r.status, r.status === 200 ? 'gravado' : await r.text());
  } catch (e) {
    log('cofre falhou (seguindo mesmo assim):', e.message);
  }
}

// ---------------------------------------------------------------- datas ----

/** Retorna {ano, mes, dia, hora, min} no fuso de São Paulo. */
function agoraSP() {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
  return {
    ano: +p.year, mes: +p.month, dia: +p.day,
    hora: p.hour === '24' ? '00' : p.hour, min: p.minute,
  };
}

const iso = (a, m, d) => `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
/** Formato que o filtro do BI espera: M/D/AAAA (sem zero à esquerda). */
const formatoBI = (a, m, d) => `${m}/${d}/${a}`;
const ultimoDia = (a, m) => new Date(Date.UTC(a, m, 0)).getUTCDate();

// Feriados em que as lojas nao abrem. Nao contam como dia util, entao ficam
// fora da media por dia util e da projecao do mes.
const FERIADOS = [
  // 2026 - feriados nacionais
  '2026-01-01', '2026-04-03', '2026-04-21', '2026-05-01', '2026-09-07', // Independencia
  '2026-10-12', '2026-11-02', '2026-11-15', '2026-11-20', '2026-12-25',
  // 2027
  '2027-01-01', '2027-03-26', '2027-04-21', '2027-05-01', '2027-09-07',
  '2027-10-12', '2027-11-02', '2027-11-15', '2027-11-20', '2027-12-25',
  // Feriado municipal, Carnaval, Corpus Christi etc.: acrescentar a data aqui (AAAA-MM-DD).
];

// Dias em que as lojas abrem so meio periodo: contam como MEIO dia util.
// Para acrescentar outro, por a data aqui (AAAA-MM-DD).
const MEIO_PERIODO = ['2026-12-24', '2026-12-31'];

/** Dia util com virgula para exibir (22.5 -> "22,5"). */
const fmtDU = n => String(n).replace('.', ',');

/** Conta dias do dia 1 ate `ate`, excluindo domingos e feriados (sabado conta; meio periodo vale 0,5). */
function diasUteis(ano, mes, ate) {
  let n = 0;
  for (let d = 1; d <= ate; d++) {
    if (new Date(Date.UTC(ano, mes - 1, d)).getUTCDay() === 0) continue;
    if (FERIADOS.includes(iso(ano, mes, d))) continue;
    n += MEIO_PERIODO.includes(iso(ano, mes, d)) ? 0.5 : 1;
  }
  return n;
}

// ------------------------------------------------------------ navegação ----

async function login(page) {
  log('abrindo o BI...');
  await page.goto(BI_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 });

  // O BI redireciona para auth.dw.net.br quando não há sessão.
  try {
    await page.waitForSelector('#Input_Email', { timeout: 20_000 });
  } catch {
    log('nenhuma tela de login apareceu — sessão já ativa?');
    return;
  }

  log('preenchendo login...');
  await page.fill('#Input_Email', process.env.DW_EMAIL);
  await page.fill('#Input_Password', process.env.DW_SENHA);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);

  if (await page.locator('#Input_Email').count()) {
    const erro = await page.locator('.validation-summary-errors, .text-danger').first()
      .innerText().catch(() => '');
    throw new Error('Login recusado pelo BI. ' + (erro || 'Confira os secrets DW_EMAIL e DW_SENHA.'));
  }
  log('login OK');
}

/**
 * Abre o Faturômetro pela lista de dashboards (BI -> Visualizar), que é o
 * único caminho confiável logo após o login.
 * O seletor é estreito de propósito: a mesma linha tem um botão Excluir.
 */
async function abrirFaturometro(page) {
  log('abrindo a lista de dashboards...');
  await page.goto(LISTA_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 });

  const linha = page.locator('tr', {
    has: page.locator('td', { hasText: new RegExp('^' + NOME_DASHBOARD + '$') }),
  }).first();
  await linha.waitFor({ state: 'visible', timeout: 90_000 });

  await linha.getByRole('button', { name: 'Visualizar', exact: true }).click();
  await page.waitForTimeout(3_000);
  log('Faturometro aberto: ' + page.url());
}

/** Ajusta o filtro de data do dashboard e espera os dados recarregarem. */
async function aplicarFiltro(page, deISO, ateISO) {
  const [a1, m1, d1] = deISO.split('-').map(Number);
  const [a2, m2, d2] = ateISO.split('-').map(Number);
  log(`filtro: ${deISO} até ${ateISO}`);

  try {
    await page.waitForSelector('text=Resumo faturômetro', { timeout: 90_000 });
  } catch (e) {
    const trecho = await page.evaluate(() => document.body.innerText.slice(0, 600)).catch(() => '(sem texto)');
    throw new Error('Dashboard não carregou. URL=' + page.url() + ' | Página mostra: ' + trecho);
  }

  const botao = page.locator(
    '[aria-label="Dashboard Parameters"], [title="Dashboard Parameters"]'
  ).first();
  await botao.click();

  const dialogo = page.locator('.dx-overlay-content, div[role="dialog"]').last();
  await dialogo.waitFor({ timeout: 20_000 });

  const campos = dialogo.locator('input[type="text"]');
  await campos.first().waitFor({ timeout: 20_000 });

  for (const [i, valor] of [formatoBI(a1, m1, d1), formatoBI(a2, m2, d2)].entries()) {
    const campo = campos.nth(i);
    await campo.click();
    await campo.press('Control+a');
    await campo.type(valor, { delay: 30 });
    await campo.press('Tab');
  }

  await dialogo.locator('text=Submit').first().click();
  await page.waitForTimeout(9_000); // DevExpress recarrega os gráficos por XHR
}

/** Lê a tabela "Resumo faturômetro" e devolve {loja: {total, atend}}. */
// permitirVazio = true por padrao: loja que nao vendeu no periodo simplesmente
// nao aparece na grade do BI, e isso vale zero, nao erro. A protecao contra
// leitura parcial da pagina e a conferencia do "Sum =" logo abaixo.
async function lerResumo(page, permitirVazio = true) {
  // A grade só lista lojas QUE VENDERAM. De manhã cedo ela pode vir vazia ou
  // com parte das lojas. Detectamos que ela carregou pelo cabeçalho 'Empresa',
  // e não pela presença de linhas DINIZ.
  let texto = null;
  for (let tentativa = 1; tentativa <= 4; tentativa++) {
    texto = await page.evaluate(() => {
      const alvos = [...document.querySelectorAll('div')].filter(
        e => e.innerText && e.innerText.includes('Resumo faturômetro') && e.innerText.includes('Empresa')
      );
      if (!alvos.length) return null;
      alvos.sort((a, b) => a.innerText.length - b.innerText.length);
      return alvos[0].innerText;
    });
    if (texto && texto.includes('DINIZ')) break;
    if (texto && permitirVazio && tentativa >= 3) break;
    await page.waitForTimeout(8_000);
  }
  if (!texto) throw new Error('Tabela "Resumo faturômetro" não carregou (sem cabeçalho).');

  const lojas = {};
  // Formato do BI: "DINIZ- LOJA 01 4,565.00 4" (número no padrão americano)
  const re = /DINIZ-\s*LOJA\s*(\d{2})\s+([\d.,]+)\s+(\d+)/g;
  let m;
  while ((m = re.exec(texto)) !== null) {
    lojas[`Loja ${m[1]}`] = {
      total: Math.round(parseFloat(m[2].replace(/,/g, '')) * 100) / 100,
      atend: parseInt(m[3], 10),
    };
  }

  const faltando = LOJAS.filter(l => !(l in lojas));
  if (faltando.length) {
    // Sem venda no período, a loja simplesmente não aparece na grade.
    if (!permitirVazio) {
      throw new Error(`Lojas ausentes na leitura: ${faltando.join(', ')}. Texto lido:\n${texto.slice(0, 500)}`);
    }
    log(`sem venda ainda em: ${faltando.join(', ')} - lancando zero`);
    for (const l of faltando) lojas[l] = { total: 0, atend: 0 };
  }

  // Confere com o "Sum =" que o próprio BI exibe, para pegar leitura parcial.
  const somaBI = texto.match(/Sum\s*=\s*([\d.,]+)/);
  if (somaBI) {
    const esperado = parseFloat(somaBI[1].replace(/,/g, ''));
    const calculado = LOJAS.reduce((s, l) => s + lojas[l].total, 0);
    if (Math.abs(esperado - calculado) > 0.5) {
      throw new Error(`Soma não bate: BI diz ${esperado}, somei ${calculado.toFixed(2)}. Leitura parcial.`);
    }
  }
  return lojas;
}

// --------------------------------------------------------------- escrita ---

const brl = n => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const num = n => n.toFixed(2);

function blocoLojas(dados, indent = '    ') {
  return LOJAS.map(l => `${indent}"${l}": {total: ${num(dados[l].total)}, atend: ${dados[l].atend}},`).join('\n');
}

/** Aplica uma substituição e falha alto se o padrão não existir mais. */
function trocar(html, regex, novo, nome) {
  const achou = html.match(regex);
  if (!achou) throw new Error(`Não encontrei "${nome}" no index.html. A estrutura mudou?`);
  if (achou.length > 1 && regex.flags.includes('g')) {
    throw new Error(`Encontrei "${nome}" ${achou.length} vezes. Arquivo possivelmente duplicado.`);
  }
  return html.replace(regex, () => novo);
}

// ------------------------------------------------------------------ main ---

async function main() {
  if (!process.env.DW_EMAIL || !process.env.DW_SENHA) {
    throw new Error('Secrets DW_EMAIL e/ou DW_SENHA não configurados no repositório.');
  }

  const t = agoraSP();
  const hojeISO = iso(t.ano, t.mes, t.dia);
  const ontem = new Date(Date.UTC(t.ano, t.mes - 1, t.dia - 1));
  const ontemISO = iso(ontem.getUTCFullYear(), ontem.getUTCMonth() + 1, ontem.getUTCDate());
  log(`hoje=${hojeISO} ontem=${ontemISO} ${t.hora}:${t.min}`);

  let html = fs.readFileSync(ARQUIVO, 'utf8');

  // Sanidade antes de mexer: o arquivo não pode estar duplicado.
  for (const [marca, padrao] of [
    ['<!DOCTYPE html>', /<!DOCTYPE html>/g],
    ['id="loginGate"', /id="loginGate"/g],
    ['id="dashboardContent"', /id="dashboardContent"/g],
  ]) {
    const n = (html.match(padrao) || []).length;
    if (n !== 1) throw new Error(`index.html corrompido: ${n} ocorrências de ${marca} (esperado 1).`);
  }

  const baseAtual = html.match(/const MONTH_BASE_DATE = "([^"]*)";/);
  if (!baseAtual) throw new Error('MONTH_BASE_DATE não encontrado no index.html.');
  const precisaRecalcular = baseAtual[1] !== ontemISO;
  log(`MONTH_BASE_DATE atual=${baseAtual[1]} -> recalcular=${precisaRecalcular}`);

  const navegador = await chromium.launch();
  const page = await (await navegador.newContext({
    viewport: { width: 1600, height: 1000 },
    locale: 'pt-BR',
  })).newPage();

  try {
    await login(page);
    // Guarda o que o BI manda para a tela, para ler o gráfico de vendedores sem consulta extra.
    const respostasBI = gravarRespostas(page);
    await abrirFaturometro(page);

    // Estado padrão do BI (mês todo), lido ANTES de filtrar: serve de referência para
    // detectar quando um filtro não pegou (o BI devolve o padrão e o painel contaria o mês em dobro).
    await page.waitForSelector('text=Resumo faturômetro', { timeout: 90_000 });
    const padrao = await lerResumo(page, true);
    const iguais = (a, b) => LOJAS.every(l => a[l].total === b[l].total && a[l].atend === b[l].atend);
    const somaT = o => LOJAS.reduce((s, l) => s + o[l].total, 0);

    // --- Ranking dos vendedores (mês até agora). Nunca derruba a atualização. ---
    await page.waitForTimeout(3_000);
    const textosGrafico = await textosDoGrafico(page);
    const atendMes = await atendimentosNaTela(page, LOJAS.reduce((s, l) => s + padrao[l].atend, 0), 'mês');

    // --- Passo 1: vendas de HOJE (toda execução) ---
    let hoje = null;
    for (let tent = 1; tent <= 3 && !hoje; tent++) {
      await aplicarFiltro(page, hojeISO, hojeISO);
      const lido = await lerResumo(page, true);
      if (t.dia === 1 || somaT(padrao) === 0 || !iguais(lido, padrao)) hoje = lido;
      else log(`filtro de hoje nao pegou (veio o mes inteiro) - tentativa ${tent}/3`);
    }
    if (!hoje) throw new Error('O BI não aplicou o filtro de hoje (continuou mostrando o mês inteiro). Abortei para não gravar número inflado.');
    const totalHoje = LOJAS.reduce((s, l) => s + hoje[l].total, 0);
    const atendHoje = LOJAS.reduce((s, l) => s + hoje[l].atend, 0);
    log(`hoje: ${brl(totalHoje)} em ${atendHoje} atendimentos`);

    // --- Ranking: vendas de hoje e do último dia de loja aberta, por vendedor (nunca derruba) ---
    let vendHoje = null, vendOntem = null;
    try {
      vendHoje = vendasNaTela(totalHoje > 0 ? await textosDoGrafico(page) : [], totalHoje, 'hoje por vendedor');
    } catch (e) { log('hoje por vendedor falhou:', e.message); }
    const du = new Date(Date.UTC(t.ano, t.mes - 1, t.dia - 1));
    while (du.getUTCDay() === 0 || FERIADOS.includes(du.toISOString().slice(0, 10))) du.setUTCDate(du.getUTCDate() - 1);
    const duISO = du.toISOString().slice(0, 10);
    try {
      await aplicarFiltro(page, duISO, duISO);
      const lidoOntem = await lerResumo(page, true);
      const totOntem = somaT(lidoOntem);
      if (t.dia > 2 && somaT(padrao) > 0 && iguais(lidoOntem, padrao)) {
        log(`filtro de ${duISO} não pegou; destaque de ontem fica de fora`);
      } else {
        const valores = vendasNaTela(totOntem > 0 ? await textosDoGrafico(page) : [], totOntem, `${duISO} por vendedor`);
        if (valores) vendOntem = { dia: `${duISO.slice(8, 10)}/${duISO.slice(5, 7)}`, mesmoMes: du.getUTCMonth() + 1 === t.mes, valores };
      }
    } catch (e) { log('leitura do último dia aberto falhou:', e.message); }

    const totalDUmes = diasUteis(t.ano, t.mes, ultimoDia(t.ano, t.mes));
    gravarVendedores({
      respostas: respostasBI,
      textos: textosGrafico,
      totalMes: somaT(padrao),
      lojasMes: padrao,
      metas: lerMetas(html),
      carimbo: `${String(t.dia).padStart(2, '0')}/${String(t.mes).padStart(2, '0')}/${t.ano} às ${t.hora}:${t.min}`,
      mesISO: `${t.ano}-${String(t.mes).padStart(2, '0')}`,
      atendMes,
      hoje: vendHoje,
      ontem: vendOntem,
      diasRestantes: totalDUmes - diasUteis(t.ano, t.mes, t.dia - 1),
    });

    html = trocar(html,
      /const TODAY = \{[\s\S]*?\n\};/,
      `const TODAY = {\n  total: ${num(totalHoje)},\n  atend: ${atendHoje},\n  stores: {\n${blocoLojas(hoje)}\n  },\n};`,
      'const TODAY');

    // --- Passo 2: saldo do mês até ontem (1x por dia) ---
    if (precisaRecalcular) {
      let base;
      if (t.dia === 1) {
        log('dia 1 do mês — zerando MONTH_BASE');
        base = Object.fromEntries(LOJAS.map(l => [l, { total: 0, atend: 0 }]));
      } else {
        base = null;
        for (let tent = 1; tent <= 3 && !base; tent++) {
          await aplicarFiltro(page, iso(t.ano, t.mes, 1), ontemISO);
          const lido = await lerResumo(page);
          // Mês até ontem não pode ser igual ao padrão (mês até hoje) se hoje já vendeu algo.
          if (somaT(hoje) === 0 || !iguais(lido, padrao)) base = lido;
          else log(`filtro do mes ate ontem nao pegou - tentativa ${tent}/3`);
        }
        if (!base) throw new Error('O BI não aplicou o filtro do mês até ontem. Abortei para não gravar número inflado.');
      }
      html = trocar(html, /const MONTH_BASE_DATE = "[^"]*";/,
        `const MONTH_BASE_DATE = "${ontemISO}";`, 'MONTH_BASE_DATE');
      html = trocar(html, /const MONTH_BASE = \{[\s\S]*?\n\};/,
        `const MONTH_BASE = {\n${blocoLojas(base, '  ')}\n};`, 'const MONTH_BASE');

      // --- Comparativo: mesmo período do mês anterior ---
      const mesAnt = t.mes === 1 ? 12 : t.mes - 1;
      const anoAnt = t.mes === 1 ? t.ano - 1 : t.ano;
      const diaAnt = Math.min(t.dia, ultimoDia(anoAnt, mesAnt));
      await aplicarFiltro(page, iso(anoAnt, mesAnt, 1), iso(anoAnt, mesAnt, diaAnt));
      const ant = await lerResumo(page);
      const dd = String(diaAnt).padStart(2, '0');
      const mm = String(mesAnt).padStart(2, '0');
      html = trocar(html, /const PREV_PERIOD = \{[\s\S]*?\n\};/,
        `const PREV_PERIOD = {\n  label: "01/${mm} a ${dd}/${mm}",\n` +
        `  total: ${num(LOJAS.reduce((s, l) => s + ant[l].total, 0))},\n` +
        `  atend: ${LOJAS.reduce((s, l) => s + ant[l].atend, 0)},\n  stores: {\n` +
        LOJAS.map(l => `    "${l}": ${num(ant[l].total)},`).join('\n') +
        `\n  },\n};`, 'const PREV_PERIOD');
      log('MONTH_BASE e PREV_PERIOD recalculados');
    }

    // --- Passo 3: dias úteis, timestamp e KPI ---
    const decorridos = diasUteis(t.ano, t.mes, t.dia);
    const totalDU = diasUteis(t.ano, t.mes, ultimoDia(t.ano, t.mes));

    const mb = html.match(/const MONTH_BASE = \{[\s\S]*?\n\};/)[0];
    const acumulado = LOJAS.reduce((s, l) => {
      const m = mb.match(new RegExp(`"${l}":\\s*\\{total:\\s*([\\d.]+)`));
      return s + (m ? parseFloat(m[1]) : 0) + hoje[l].total;
    }, 0);
    const media = acumulado / decorridos;
    log(`acumulado do mês: ${brl(acumulado)} · média/dia útil: ${brl(media)}`);

    const dataFmt = `${String(t.dia).padStart(2, '0')}/${String(t.mes).padStart(2, '0')}/${t.ano}`;
    html = trocar(html, /Atualizado em \d{2}\/\d{2}\/\d{4} às \d{2}:\d{2}/,
      `Atualizado em ${dataFmt} às ${t.hora}:${t.min}`, 'carimbo de atualização');
    // Período do cabeçalho acompanha o mês corrente (antes ficava preso no mês anterior).
    html = trocar(html, /Período: \d{2}\/\d{2}\/\d{4} a \d{2}\/\d{2}\/\d{4}/,
      `Período: 01/${String(t.mes).padStart(2, '0')}/${t.ano} a ${String(ultimoDia(t.ano, t.mes)).padStart(2, '0')}/${String(t.mes).padStart(2, '0')}/${t.ano}`, 'Período do cabeçalho');
    html = trocar(html, /const DIAS_UTEIS_DECORRIDOS = [\d.]+;/,
      `const DIAS_UTEIS_DECORRIDOS = ${decorridos};`, 'DIAS_UTEIS_DECORRIDOS');
    html = trocar(html, /const DIAS_UTEIS_TOTAL = [\d.]+;/,
      `const DIAS_UTEIS_TOTAL = ${totalDU};`, 'DIAS_UTEIS_TOTAL');
    html = trocar(html,
      /<div class="label">Média por dia útil \([\d.,]+\/[\d.,]+\)<\/div>\s*<div class="value gold">[^<]*<\/div>/,
      `<div class="label">Média por dia útil (${fmtDU(decorridos)}/${fmtDU(totalDU)})</div>\n        ` +
      `<div class="value gold">${brl(media)}</div>`, 'KPI Média por dia útil');

    // --- Passo 4: validação antes de gravar ---
    for (const [marca, padrao] of [
      ['<!DOCTYPE html>', /<!DOCTYPE html>/g],
      ['id="loginGate"', /id="loginGate"/g],
      ['id="pwBtn"', /id="pwBtn"/g],
      ['</html>', /<\/html>/g],
    ]) {
      const n = (html.match(padrao) || []).length;
      if (n !== 1) throw new Error(`Resultado inválido: ${n} ocorrências de ${marca}.`);
    }
    for (const bloco of html.match(/<script[^>]*>[\s\S]*?<\/script>/g) || []) {
      const js = bloco.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
      new Function(js); // lança se houver erro de sintaxe
    }

    fs.writeFileSync(ARQUIVO, html, 'utf8');

    // Espelha os mesmos numeros no cofre do Cloudflare.
    await enviarAoCofre({
      carimbo: dataFmt + ' as ' + t.hora + ':' + t.min,
      monthBaseDate: (html.match(/const MONTH_BASE_DATE = "([^"]*)"/) || [])[1] || '',
      monthBase: lerMonthBase(html),
      today: { total: totalHoje, atend: atendHoje, stores: hoje },
      diasUteis: { decorridos: decorridos, total: totalDU },
      prevPeriod: lerPrevPeriod(html),
    });
    // Venda do dia e do mês por loja num arquivo aberto (sem senha), para a rotina do fechamento ler.
    try {
      const metasLoja = lerMetas(html);
      const r2 = x => Math.round(x * 100) / 100;
      const mesLoja = l => {
        const m = mb.match(new RegExp(`"${l}":\\s*\\{total:\\s*([\\d.]+)`));
        return (m ? parseFloat(m[1]) : 0) + hoje[l].total;
      };
      fs.writeFileSync('vendas-hoje.json', JSON.stringify({
        atualizado: `${dataFmt} às ${t.hora}:${t.min}`,
        dia: hojeISO,
        hoje: {
          total: r2(totalHoje),
          atendimentos: atendHoje,
          lojas: LOJAS.map(l => ({ loja: l, vendido: r2(hoje[l].total), atendimentos: hoje[l].atend })),
        },
        mes: {
          total: r2(acumulado),
          dias_uteis_decorridos: decorridos,
          dias_uteis_total: totalDU,
          lojas: LOJAS.map(l => ({ loja: l, vendido: r2(mesLoja(l)), meta: metasLoja[l] || 0 })),
        },
      }, null, 2) + '\n', 'utf8');
      log('vendas-hoje.json gravado');
    } catch (e) { log('vendas-hoje.json falhou (seguindo mesmo assim):', e.message); }
    fs.writeFileSync('resumo.txt',
      `Hoje: ${brl(totalHoje)} (${atendHoje} atendimentos)\n` +
      `Mês: ${brl(acumulado)} · dia útil ${fmtDU(decorridos)}/${fmtDU(totalDU)}\n` +
      `Zeradas hoje: ${LOJAS.filter(l => hoje[l].atend === 0).join(', ') || 'nenhuma'}\n`);
    log('index.html atualizado com sucesso');
  } catch (e) {
    await page.screenshot({ path: 'erro.png', fullPage: true }).catch(() => {});
    throw e;
  } finally {
    await navegador.close();
  }
}

main().catch(e => { console.error('[dashboard] FALHOU:', e.message); process.exit(1); });
