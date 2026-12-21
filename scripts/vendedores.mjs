/**
 * Ranking de vendedores para a TV das lojas.
 *
 * Lê o gráfico "Faturômetro por vendedor" a partir das respostas que o
 * próprio BI já manda para a tela (sem consulta extra e sem novo login),
 * liga cada vendedor à loja dele pelo equipes.json e grava vendedores.json,
 * que a página ranking.html lê.
 *
 * Tudo aqui é à prova de falha: se der qualquer problema, o Faturômetro
 * continua sendo atualizado normalmente e o vendedores.json antigo fica.
 */

import fs from 'node:fs';
import path from 'node:path';

const log = (...a) => console.log('[ranking]', ...a);
const ARQ_EQUIPES = path.resolve('equipes.json');
const ARQ_SAIDA = path.resolve('vendedores.json');

export const semAcento = s => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** Começa a guardar as respostas do BI. Chamar antes de abrir o Faturômetro. */
export function gravarRespostas(page) {
  const lista = [];
  page.on('response', async r => {
    try {
      if (!/dataweb\.com\.br/i.test(r.url())) return;
      const tipo = r.request().resourceType();
      if (tipo !== 'xhr' && tipo !== 'fetch') return;
      const ct = (r.headers()['content-type'] || '').toLowerCase();
      const txt = await r.text();
      if (txt.length < 20 || txt.length > 8_000_000) return;
      lista.push({ url: r.url(), txt, ct, metodo: r.request().method() });
      if (lista.length > 400) lista.shift();
    } catch { /* resposta que não dá para ler: ignora */ }
  });
  return lista;
}

/** Tenta transformar o texto em JSON, inclusive JSON dentro de string. */
function paraJSON(txt) {
  let v;
  try { v = JSON.parse(txt); } catch { return null; }
  for (let i = 0; i < 3 && typeof v === 'string'; i++) {
    try { v = JSON.parse(v); } catch { break; }
  }
  return typeof v === 'object' && v !== null ? v : null;
}

function* percorrer(no, prof = 0) {
  if (!no || typeof no !== 'object' || prof > 40) return;
  yield no;
  for (const k of Object.keys(no)) yield* percorrer(no[k], prof + 1);
}

const ehNumero = x => typeof x === 'number' && Number.isFinite(x);

/**
 * Procura, em todas as respostas, listas "nome -> valor" que tenham nomes
 * de vendedores conhecidos. Devolve candidatos {origem, valores: Map}.
 */
function candidatos(respostas, conhecidos) {
  const ehVendedor = s => {
    const n = semAcento(s);
    return n && conhecidos.some(k => n === k || n.startsWith(k + ' '));
  };
  const out = [];

  for (const { url, txt } of respostas) {
    if (!conhecidos.some(k => semAcento(txt).includes(k))) continue;
    const raiz = paraJSON(txt);
    if (!raiz) continue;

    for (const no of percorrer(raiz)) {
      // Formato de dados do DevExpress Dashboard:
      // EncodeMaps: {dimensao: [valores]}, Slices: [{KeyIds:[dimensao], Data:{"[i]": {medida: valor}}}]
      const mapas = no.EncodeMaps || no.encodeMaps;
      const fatias = no.Slices || no.slices;
      if (mapas && typeof mapas === 'object' && Array.isArray(fatias)) {
        for (const [dim, nomes] of Object.entries(mapas)) {
          if (!Array.isArray(nomes) || nomes.filter(ehVendedor).length < 2) continue;
          for (const f of fatias) {
            const chaves = f.KeyIds || f.keyIds;
            const dados = f.Data || f.data;
            if (!Array.isArray(chaves) || chaves.length !== 1 || chaves[0] !== dim || !dados) continue;
            const porMedida = {};
            for (const [k, med] of Object.entries(dados)) {
              const i = parseInt(String(k).replace(/\D+/g, ''), 10);
              if (!Number.isInteger(i) || nomes[i] == null || !med || typeof med !== 'object') continue;
              for (const [m, v] of Object.entries(med)) {
                if (!ehNumero(v)) continue;
                (porMedida[m] ||= new Map()).set(String(nomes[i]), v);
              }
            }
            for (const [m, valores] of Object.entries(porMedida)) {
              out.push({ origem: `${url} · ${dim}/${m}`, valores });
            }
          }
        }
      }

      // Formato genérico: lista de objetos com um nome e números.
      if (Array.isArray(no) && no.length >= 2 && no.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
        const campoNome = Object.keys(no[0]).find(k => no.filter(x => typeof x[k] === 'string' && ehVendedor(x[k])).length >= 2);
        if (campoNome) {
          for (const k of Object.keys(no[0])) {
            if (!no.every(x => ehNumero(x[k]))) continue;
            out.push({ origem: `${url} · ${campoNome}/${k}`, valores: new Map(no.map(x => [String(x[campoNome]), x[k]])) });
          }
        }
      }
    }
  }
  return out;
}

/** Liga um nome do BI a um vendedor do equipes.json (ou a nenhum). */
function ligar(nomeBI, equipe) {
  const n = semAcento(nomeBI);
  const achou = equipe.filter(v => n === v.chave || n.startsWith(v.chave + ' '));
  if (achou.length <= 1) return achou[0] || null;
  // Mais de um combina (ex.: "Brenda"): fica com o mais específico, se for único.
  const maior = Math.max(...achou.map(v => v.chave.length));
  const melhores = achou.filter(v => v.chave.length === maior);
  return melhores.length === 1 ? melhores[0] : null;
}

/**
 * Lê os vendedores do mês e grava vendedores.json.
 * respostas: lista de gravarRespostas; totalMes: soma do Resumo faturômetro
 * no estado padrão (mês todo); lojasMes: {"Loja 01": {total}} desse mesmo estado;
 * metas: {"Loja 01": 190000}; carimbo: "18/12/2026 às 13:14".
 */
/**
 * Lê os textos do gráfico na ordem em que aparecem: primeiro os nomes (eixo),
 * depois a escala (0K, 25K...), depois os valores de cada barra, na mesma ordem.
 */
function daTela(textos) {
  if (!Array.isArray(textos) || !textos.length) return null;
  let i = textos.findIndex(t => /^total vendido$/i.test(t));
  const resto = textos.slice(i + 1);
  const ehEscala = t => /^-?\d+([.,]\d+)?\s*[KMB]?$/i.test(t) && !/^[\d,]+\.\d{2}$/.test(t);
  const ehValor = t => /^-?[\d,]+\.\d{2}$/.test(t);
  const fimNomes = resto.findIndex(t => ehEscala(t) || ehValor(t));
  if (fimNomes < 2) return null;
  const nomes = resto.slice(0, fimNomes);
  const valores = resto.slice(fimNomes).filter(ehValor).map(t => parseFloat(t.replace(/,/g, '')));
  if (nomes.length !== valores.length) {
    log(`na tela: ${nomes.length} nomes e ${valores.length} valores, não dá para casar`);
    return null;
  }
  return { origem: 'gráfico na tela', valores: new Map(nomes.map((n, k) => [n, valores[k]])) };
}

export function gravarVendedores({ respostas, textos, totalMes, lojasMes, metas, carimbo, mesISO }) {
  try {
    const cfg = JSON.parse(fs.readFileSync(ARQ_EQUIPES, 'utf8'));
    const equipe = cfg.lojas.flatMap(l => l.vendedores.map(v => ({ ...v, loja: l.id, chave: semAcento(v.no_bi || v.nome) })));
    const conhecidos = [...new Set(equipe.map(v => v.chave.split(' ')[0]))];

    const tela = daTela(textos);
    const cands = [...(tela ? [tela] : []), ...candidatos(respostas, conhecidos)];
    log(`${respostas.length} respostas do BI guardadas, ${cands.length} listas com nomes de vendedores`);

    // A lista certa é a do total vendido: a soma dela bate com o total do mês.
    // (O gráfico de ticket médio também tem os nomes, mas a soma não bate.)
    const avaliados = cands.map(c => {
      const soma = [...c.valores.values()].reduce((s, v) => s + v, 0);
      return { ...c, soma, erro: totalMes > 0 ? Math.abs(soma - totalMes) / totalMes : Infinity };
    }).sort((a, b) => a.erro - b.erro);
    for (const c of avaliados.slice(0, 6)) {
      log(`  candidato: ${c.valores.size} nomes, soma ${c.soma.toFixed(2)} (total do mês ${totalMes.toFixed(2)}) <- ${c.origem.slice(-120)}`);
    }
    const escolhido = avaliados.find(c => c.erro <= 0.01);
    if (!escolhido) {
      log('não achei a lista de vendedores que bate com o total do mês; vendedores.json não foi alterado');
      // Pista para ajustar a leitura: o que o BI mandou e onde os nomes apareceram.
      for (const { url, txt, ct, metodo } of respostas) {
        const T = semAcento(txt);
        const k = conhecidos.find(c => new RegExp('\\b' + c + '\\b').test(T));
        log(`  resposta ${metodo} ${url.replace(/\?.*$/, '').slice(-90)} [${ct}] ${txt.length} caracteres${k ? ' - tem ' + k : ''}`);
        if (k) {
          const i = txt.toUpperCase().indexOf(k);
          log(`    ...${txt.slice(Math.max(0, i - 300), i + 300).replace(/\s+/g, ' ')}...`);
        }
      }
      return false;
    }

    const vendidoPor = new Map();          // vendedor do equipes.json -> valor
    const semLoja = [];
    const foraDaTv = [];
    const repetidos = [];
    const ignorar = (cfg.fora_da_tv || []).map(semAcento);
    for (const [nomeBI, valor] of escolhido.valores) {
      const nb = semAcento(nomeBI);
      if (ignorar.some(k => nb === k || nb.startsWith(k + ' '))) { foraDaTv.push(nomeBI); continue; }
      const v = ligar(nomeBI, equipe);
      if (!v) { semLoja.push({ nome_bi: nomeBI, vendido: Math.round(valor * 100) / 100 }); continue; }
      if (vendidoPor.has(v)) repetidos.push(nomeBI);
      vendidoPor.set(v, (vendidoPor.get(v) || 0) + valor);
    }

    const saida = {
      atualizado: carimbo,
      mes: mesISO,
      lojas: cfg.lojas.map(l => ({
        id: l.id,
        nome: l.nome,
        meta: metas[`Loja ${l.id}`] || 0,
        vendido: Math.round(((lojasMes[`Loja ${l.id}`] || {}).total || 0) * 100) / 100,
        vendedores: l.vendedores.map(v => {
          const e = equipe.find(x => x.loja === l.id && x.nome === v.nome);
          return { nome: v.nome, vendido: Math.round((vendidoPor.get(e) || 0) * 100) / 100 };
        }),
      })),
      sem_loja: semLoja.sort((a, b) => b.vendido - a.vendido),
      fora_da_tv: foraDaTv,
      nomes_juntados: repetidos,
    };

    fs.writeFileSync(ARQ_SAIDA, JSON.stringify(saida, null, 2) + '\n', 'utf8');
    log(`vendedores.json gravado: ${vendidoPor.size} vendedores ligados a uma loja, ${semLoja.length} sem loja`);
    if (semLoja.length) log('  sem loja: ' + semLoja.map(s => s.nome_bi).join(', '));
    if (foraDaTv.length) log('  fora da TV (equipes.json): ' + foraDaTv.join(', '));
    return true;
  } catch (e) {
    log('falhou (o Faturômetro segue normal):', e.message);
    return false;
  }
}

/**
 * Rola até o gráfico "Faturômetro por vendedor" (o BI só carrega o que está
 * visível) e devolve os textos do gráfico, para diagnóstico e leitura.
 */
export async function textosDoGrafico(page) {
  try {
    await page.evaluate(() => {
      const alvo = [...document.querySelectorAll('div')].find(e => e.childElementCount < 6 && /por vendedor/i.test(e.textContent || '') && (e.textContent || '').length < 80);
      if (alvo) alvo.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(6_000);
    const r = await page.evaluate(() => {
      const caixas = [...document.querySelectorAll('div')].filter(e => /Fatur.metro por vendedor/i.test(e.textContent || '') && e.querySelector('svg'));
      caixas.sort((a, b) => a.textContent.length - b.textContent.length);
      const c = caixas[0];
      if (!c) return { achou: false };
      return { achou: true, textos: [...c.querySelectorAll('svg text')].map(t => t.textContent.trim()).filter(Boolean), titulos: [...c.querySelectorAll('[aria-label],[title]')].slice(0, 20).map(e => e.getAttribute('aria-label') || e.getAttribute('title')) };
    });
    // Volta a tela para o topo, como estava, antes dos filtros de data.
    await page.evaluate(() => {
      const topo = [...document.querySelectorAll('div')].find(e => /Resumo fatur.metro/i.test(e.textContent || '') && (e.textContent || '').length < 60);
      if (topo) topo.scrollIntoView({ block: 'start' });
      window.scrollTo(0, 0);
    }).catch(() => {});
    if (!r.achou) { log('gráfico "Faturômetro por vendedor" não encontrado na tela'); return null; }
    log(`gráfico por vendedor: ${r.textos.length} textos: ${r.textos.slice(0, 80).join(' | ')}`);
    if (r.titulos.length) log(`  rótulos: ${r.titulos.join(' | ')}`);
    return r.textos;
  } catch (e) {
    log('leitura da tela do gráfico falhou:', e.message);
    return null;
  }
}

/** Lê as metas do storeMeta do index.html: {"Loja 01": 190000, ...}. */
export function lerMetas(html) {
  const bloco = (html.match(/const storeMeta = \[[\s\S]*?\];/) || [''])[0];
  const out = {};
  const re = /name:\s*"(Loja \d{2})",\s*meta:\s*([\d.]+)/g;
  let m;
  while ((m = re.exec(bloco)) !== null) out[m[1]] = parseFloat(m[2]);
  return out;
}

/**
 * Diagnóstico (21/12/2026): rola o painel inteiro e registra no log o título
 * e os primeiros textos de cada gráfico/tabela, para achar ticket médio e
 * clientes atendidos por vendedor. Só lê; nunca derruba a atualização.
 */
export async function mapearPainel(page) {
  try {
    const altura = await page.evaluate(() => document.body.scrollHeight);
    for (let y = 0; y <= altura + 1000; y += 700) {
      await page.evaluate(v => {
        window.scrollTo(0, v);
        for (const e of document.querySelectorAll('*')) {
          if (e.scrollHeight > e.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(e).overflowY)) e.scrollTop = v;
        }
      }, y);
      await page.waitForTimeout(2_500);
    }
    await page.waitForTimeout(4_000);
    const itens = await page.evaluate(() => {
      const out = [];
      const vistos = new Set();
      const cands = [...document.querySelectorAll('[class*="dashboard-item"],[class*="dx-dashboard"],[class*="item-container"]')];
      for (const c of cands) {
        const t = (c.innerText || '').trim();
        const svgT = [...c.querySelectorAll('svg text')].map(x => x.textContent.trim()).filter(Boolean);
        const chave = (t.slice(0, 120) + '|' + svgT.slice(0, 5).join(','));
        if (vistos.has(chave) || (!t && !svgT.length)) continue;
        vistos.add(chave);
        out.push({ cls: String(c.className).slice(0, 80), texto: t.slice(0, 600).replace(/\s+/g, ' '), svg: svgT.slice(0, 40).join(' | ') });
        if (out.length > 60) break;
      }
      return { out, corpo: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 6000) };
    });
    console.log('[mapa] corpo da página: ' + itens.corpo);
    for (const it of itens.out) console.log(`[mapa] (${it.cls}) ${it.texto} || svg: ${it.svg}`);
    await page.evaluate(() => { window.scrollTo(0, 0); for (const e of document.querySelectorAll('*')) if (e.scrollTop) e.scrollTop = 0; }).catch(() => {});
    await page.waitForTimeout(3_000);
  } catch (e) {
    console.log('[mapa] falhou:', e.message);
  }
}
