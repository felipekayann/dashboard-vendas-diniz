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
function daTela(textos, nomesReserva) {
  if (!Array.isArray(textos) || !textos.length) return null;
  // O título pode vir inteiro ("Total vendido") ou cortado ("Total vend..."), no começo ou no fim.
  const resto = textos.filter(t => !/^total vend/i.test(t));
  const ehEscala = t => /^-?\d+([.,]\d+)?\s*[KMB]?$/i.test(t) && !/^[\d,]+\.\d{2}$/.test(t);
  const ehValor = t => /^-?[\d,]+\.\d{2}$/.test(t);
  // Nomes e valores saem na mesma ordem; a escala (0K, 25K...) pode vir antes ou depois dos nomes.
  const nomes = resto.filter(t => !ehEscala(t) && !ehValor(t));
  const valores = resto.filter(ehValor).map(t => parseFloat(t.replace(/,/g, '')));
  if (!nomes.length) {
    // Com muitos vendedores o BI esconde os nomes do eixo e deixa só os valores.
    // As barras saem em ordem alfabética, então os nomes vêm da tabela de atendimentos.
    if (nomesReserva && nomesReserva.length && nomesReserva.length === valores.length) {
      const ord = [...nomesReserva].sort((a, b) => { const x = semAcento(a), y = semAcento(b); return x < y ? -1 : x > y ? 1 : 0; });
      log(`na tela: só valores (${valores.length}); nomes da tabela de atendimentos em ordem alfabética`);
      return { origem: 'gráfico na tela (nomes da tabela)', alfabetica: true, valores: new Map(ord.map((n, k) => [n, valores[k]])) };
    }
    if (valores.length) log(`na tela: ${valores.length} valores sem nomes e ${nomesReserva ? nomesReserva.length : 0} nomes na tabela, não dá para casar`);
    return null;
  }
  if (nomes.length !== valores.length) {
    log(`na tela: ${nomes.length} nomes e ${valores.length} valores, não dá para casar`);
    return null;
  }
  return { origem: 'gráfico na tela', valores: new Map(nomes.map((n, k) => [n, valores[k]])) };
}

export function vendasNaTela(textos, total, rotulo) {
  if (total === 0) return new Map();
  const t = daTela(textos);
  if (!t) { log(`${rotulo}: gráfico por vendedor não lido`); return null; }
  const soma = [...t.valores.values()].reduce((a, b) => a + b, 0);
  if (Math.abs(soma - total) > Math.max(1, total * 0.01)) {
    log(`${rotulo}: soma do gráfico ${soma.toFixed(2)} não bate com o total ${total.toFixed(2)}; ignorado`);
    return null;
  }
  log(`${rotulo}: ${t.valores.size} vendedores, soma ${soma.toFixed(2)}`);
  return t.valores;
}

export function gravarVendedores({ respostas, textos, totalMes, lojasMes, metas, carimbo, mesISO, atendMes, hoje, ontem, diasRestantes }) {
  try {
    const cfg = JSON.parse(fs.readFileSync(ARQ_EQUIPES, 'utf8'));
    const equipe = cfg.lojas.flatMap(l => l.vendedores.map(v => ({ ...v, loja: l.id, chave: semAcento(v.no_bi || v.nome) })));
    const conhecidos = [...new Set(equipe.map(v => v.chave.split(' ')[0]))];

    const tela = daTela(textos, atendMes ? [...atendMes.keys()] : null);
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

    if (escolhido.alfabetica) {
      // Confere o casamento por ordem: ninguém pode ter vendido hoje mais do que no mês,
      // e os vendedores de cada loja não podem somar mais do que a loja.
      const porLojaTela = new Map();
      for (const [nomeBI, valor] of escolhido.valores) {
        if (hoje && hoje.has(nomeBI) && hoje.get(nomeBI) > valor + 0.01) {
          log(`casamento por ordem falhou: ${nomeBI} vendeu hoje ${hoje.get(nomeBI)} e no mês ${valor}; vendedores.json não foi alterado`);
          return false;
        }
        const v = ligar(nomeBI, equipe);
        if (v) porLojaTela.set(v.loja, (porLojaTela.get(v.loja) || 0) + valor);
      }
      for (const [loja, soma] of porLojaTela) {
        const tot = ((lojasMes[`Loja ${loja}`] || {}).total) || 0;
        if (soma > tot + Math.max(1, tot * 0.03)) {
          log(`casamento por ordem falhou: vendedores da Loja ${loja} somam ${soma.toFixed(2)}, a loja vendeu ${tot.toFixed(2)}; vendedores.json não foi alterado`);
          return false;
        }
      }
      log('casamento por ordem conferido (hoje e soma por loja)');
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

    // Soma um mapa "nome do BI -> número" em cada vendedor do equipes.json.
    const porVendedor = mapa => {
      if (!mapa) return null;
      const out = new Map();
      for (const [nomeBI, valor] of mapa) {
        const v = ligar(nomeBI, equipe);
        if (v) out.set(v, (out.get(v) || 0) + valor);
      }
      return out;
    };
    const atendPor = porVendedor(atendMes);
    const hojePor = porVendedor(hoje);
    const ontemPor = porVendedor(ontem && ontem.valores);
    const r2 = x => Math.round(x * 100) / 100;
    const ordem = arr => {
      const o = [...arr].sort((a, b) => b.v - a.v);
      return new Map(o.map((x, i) => [x.e, i + 1]));
    };

    // Destaque de ontem por loja: quem mais vendeu e quem subiu no ranking da loja.
    const destaque = l => {
      if (!ontemPor) return null;
      const eq = equipe.filter(x => x.loja === l.id);
      const lista = eq.map(e => ({ e, ontem: ontemPor.get(e) || 0 }));
      const melhor = [...lista].sort((a, b) => b.ontem - a.ontem)[0];
      const out = { dia: ontem.dia, maior: melhor && melhor.ontem > 0 ? { nome: melhor.e.nome, vendido: r2(melhor.ontem) } : null, subiram: [],
        vendas: [...lista].sort((a, b) => b.ontem - a.ontem).map(x => ({ nome: x.e.nome, vendido: r2(x.ontem) })) };
      if (ontem.mesmoMes && hojePor) {
        const ateOntem = eq.map(e => ({ e, v: (vendidoPor.get(e) || 0) - (hojePor.get(e) || 0) }));
        const antes = ateOntem.map(x => ({ e: x.e, v: x.v - (ontemPor.get(x.e) || 0) }));
        const pd = ordem(antes), pa = ordem(ateOntem);
        out.subiram = eq.filter(e => pa.get(e) < pd.get(e)).map(e => ({ nome: e.nome, de: pd.get(e), para: pa.get(e) }))
          .sort((a, b) => (b.de - b.para) - (a.de - a.para));
      }
      return out;
    };

    const saida = {
      atualizado: carimbo,
      dias_uteis_restantes: diasRestantes ?? null,
      degraus_vendedor: [0, 10000, 20000, 30000],
      mes: mesISO,
      lojas: cfg.lojas.map(l => ({
        id: l.id,
        nome: l.nome,
        meta: metas[`Loja ${l.id}`] || 0,
        vendido: Math.round(((lojasMes[`Loja ${l.id}`] || {}).total || 0) * 100) / 100,
        vendedores: l.vendedores.map(v => {
          const e = equipe.find(x => x.loja === l.id && x.nome === v.nome);
          const vendido = r2(vendidoPor.get(e) || 0);
          const atend = atendPor ? Math.round(atendPor.get(e) || 0) : null;
          return {
            nome: v.nome,
            vendido,
            atendimentos: atend,
            ticket: atend ? r2(vendido / atend) : null,
            hoje: hojePor ? r2(hojePor.get(e) || 0) : null,
          };
        }),
        ontem: destaque(l),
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
    let r = { achou: false };
    for (let tent = 1; tent <= 4 && !(r.achou && r.textos.length); tent++) {
    await page.waitForTimeout(tent === 1 ? 6_000 : 5_000);
    r = await page.evaluate(() => {
      // Só a caixa que tem o gráfico (svg com textos); a barra do título também tem ícones em svg.
      const caixas = [...document.querySelectorAll('div')].filter(e => /Fatur.metro por vendedor/i.test(e.textContent || '') && e.querySelector('svg text'));
      caixas.sort((a, b) => a.textContent.length - b.textContent.length);
      const c = caixas[0];
      if (!c) return { achou: false };
      return { achou: true, textos: [...c.querySelectorAll('svg text')].map(t => t.textContent.trim()).filter(Boolean), titulos: [...c.querySelectorAll('[aria-label],[title]')].slice(0, 20).map(e => e.getAttribute('aria-label') || e.getAttribute('title')) };
    });
    }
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
 * Lê a tabela "Ticket médio por vendedor" (Vendedor | Atendimentos | Ticket médio)
 * e devolve nome do BI -> atendimentos. Confere com a soma de atendimentos do Resumo.
 */
export async function atendimentosNaTela(page, totalAtend, rotulo) {
  try {
    await page.evaluate(() => {
      const alvo = [...document.querySelectorAll('div')].find(e => e.childElementCount < 6 && /dio por vendedor/i.test(e.textContent || '') && (e.textContent || '').length < 60);
      if (alvo) alvo.scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(5_000);
    // A grade só desenha o que já apareceu na tela: rola o painel inteiro (como uma pessoa faria)
    // e lê a tabela a cada passo, juntando as linhas pelo nome.
    const mapa = new Map();
    let achou = false;
    const ler = async () => {
      const txt = await page.evaluate(() => {
        const caixas = [...document.querySelectorAll('.dx-dashboard-item-container, [class*="item-container"]')]
          .filter(e => /dio por vendedor/i.test(e.innerText || '') && /Atendimentos/.test(e.innerText || ''));
        caixas.sort((a, b) => a.innerText.length - b.innerText.length);
        return caixas[0] ? caixas[0].innerText : null;
      });
      if (!txt) return;
      achou = true;
      const corpo = txt.slice(txt.search(/Ticket m.dio/i) + 12);
      const re = /([^\d\n\t]+?)\s+(\d+)\s+([\d,]+\.\d{2})/g;
      let m;
      while ((m = re.exec(corpo)) !== null) {
        const nome = m[1].trim();
        if (!nome || /^(Sum|Avg)\b/i.test(nome) || /=/.test(nome)) continue;
        mapa.set(nome, parseInt(m[2], 10));
      }
    };
    await ler();
    const altura = await page.evaluate(() => Math.max(document.body.scrollHeight, ...[...document.querySelectorAll('*')].map(e => e.scrollHeight)));
    for (let y = 0; y <= altura + 700; y += 600) {
      await page.evaluate(v => {
        window.scrollTo(0, v);
        for (const e of document.querySelectorAll('*')) {
          if (e.scrollHeight > e.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(e).overflowY)) e.scrollTop = v;
        }
      }, y);
      await page.waitForTimeout(900);
      await ler();
    }
    if (!achou) { log(`${rotulo}: tabela de ticket médio não encontrada`); return null; }
    const soma = [...mapa.values()].reduce((a, b) => a + b, 0);
    if (soma !== totalAtend) {
      log(`${rotulo}: atendimentos da tabela somam ${soma}, o Resumo diz ${totalAtend}; ignorado`);
      return null;
    }
    log(`${rotulo}: atendimentos de ${mapa.size} vendedores, soma ${soma}`);
    return mapa;
  } catch (e) {
    log(`${rotulo}: leitura dos atendimentos falhou:`, e.message);
    return null;
  } finally {
    await page.evaluate(() => { window.scrollTo(0, 0); for (const e of document.querySelectorAll('*')) if (e.scrollTop) e.scrollTop = 0; }).catch(() => {});
    await page.waitForTimeout(1_500);
  }
}
