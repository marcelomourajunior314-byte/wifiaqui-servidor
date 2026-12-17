// WiFi Aqui — Servidor v3.0 (Cloudflare Workers)
// Mesmas rotas do server.js (Railway). Diferenças:
//  - vendas (inclusive pendentes) ficam no Gist, porque o Worker não guarda memória entre acessos
//  - Mikrotik via RouterOS API (TCP 8728) usando sockets do Cloudflare
import { connect } from 'cloudflare:sockets';
import { DurableObject } from 'cloudflare:workers';
import { decidir, lerUsuarios, topConsumo, mesclarConfig, fmtRate, CONFIG_PADRAO, segundosUptime, contabilizar, qualidade } from './rede.js';

const VERSAO = '4.2-cloudflare';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': '*' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });

const planosDefault = [
  { id: 'plano-10min',  nome: 'Flash',    descricao: '10 minutos de acesso', minutos: 10,  preco: 200,  ativo: true },
  { id: 'plano-30min',  nome: 'Expresso', descricao: '30 minutos de acesso', minutos: 30,  preco: 500,  ativo: true },
  { id: 'plano-60min',  nome: 'Turbo',    descricao: '1 hora de acesso',     minutos: 60,  preco: 800,  ativo: true, popular: true },
  { id: 'plano-120min', nome: 'Power',    descricao: '2 horas de acesso',    minutos: 120, preco: 1200, ativo: true },
];

// ---------------- Gist (com cache curto para aguentar o polling do portal) ----------------
let cache = { t: 0, gist: null };
const gh = env => ({ 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'wifiaqui-worker', ...(env.GITHUB_TOKEN ? { Authorization: `token ${env.GITHUB_TOKEN}` } : {}) });
async function gist(env, fresco = false) {
  if (!fresco && cache.gist && Date.now() - cache.t < 4000) return cache.gist;
  const r = await fetch(`https://api.github.com/gists/${env.WIFIAQUI_GIST_ID}`, { headers: gh(env) });
  if (!r.ok) { console.error('gist', r.status); if (fresco) throw new Error('gist ' + r.status); return cache.gist; }
  cache = { t: Date.now(), gist: await r.json() };
  return cache.gist;
}
async function arquivo(env, g, nome) {
  const f = g?.files?.[nome]; if (!f) return null;
  if (!f.truncated) return f.content;
  const r = await fetch(f.raw_url, { headers: gh(env) }); return r.ok ? r.text() : null;
}
async function salvar(env, nome, dados) {
  if (!env.GITHUB_TOKEN) return false;
  const r = await fetch(`https://api.github.com/gists/${env.WIFIAQUI_GIST_ID}`, {
    method: 'PATCH', headers: { ...gh(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: { [nome]: { content: JSON.stringify(dados, null, 2) } } }),
  });
  cache.t = 0; // força reler
  cachePlanos.t = 0;
  return r.ok;
}
let cachePlanos = { t: 0, v: null };
async function lerPlanos(env, fresco) {
  if (!fresco && cachePlanos.v && Date.now() - cachePlanos.t < 5000) return cachePlanos.v; // portal abre mais rápido (planos mudam pouco)
  try { const t = await arquivo(env, await gist(env), 'planos.json'); const v = t ? JSON.parse(t) : planosDefault; cachePlanos = { t: Date.now(), v }; return v } catch { return cachePlanos.v || planosDefault }
}
// Vendas: ficam no Durable Object (leitura/gravação atômica e rápida, sem corrida entre webhook, retorno e sincronização).
// O Gist guarda só uma cópia de segurança (e semeia o DO na primeira vez).
async function lerVendasGist(env) { const t = await arquivo(env, await gist(env, true), 'vendas.json'); return t ? JSON.parse(t) : []; }
async function vOp(env, op, corpo) {
  const r = await rede(env).fetch('https://rede/vendas/' + op, { method: 'POST', body: JSON.stringify(corpo || {}) });
  if (!r.ok) throw new Error('vendas ' + op + ' ' + r.status);
  return r.json();
}
async function vListar(env) {
  const r = await vOp(env, 'listar');
  if (r.semeado) return r.vendas;
  const antigas = await lerVendasGist(env).catch(() => null);
  if (antigas === null) throw new Error('vendas: Gist ilegível na primeira carga');
  await vOp(env, 'semear', { vendas: antigas });
  return antigas;
}
async function lerVendas(env) { try { return await vListar(env); } catch (e) { console.error('lerVendas', e.message); return []; } }
async function vEspelhar(env) { try { const v = (await vOp(env, 'listar')).vendas || []; if (!(await salvar(env, 'vendas.json', v)) && !(await salvar(env, 'vendas.json', v))) console.error('espelho do Gist falhou'); } catch (e) { console.error('espelho', e.message); } }
const salvarPlanos = (env, p) => salvar(env, 'planos.json', p);

async function telegram(env, msg) {
  if (!env.TG_BOT_TOKEN) return;
  try { await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text: msg }) }) }
  catch (e) { console.error('telegram', e.message) }
}

// ---------------- Mikrotik: cliente mínimo da RouterOS API ----------------
function encLen(n) {
  if (n < 0x80) return [n];
  if (n < 0x4000) return [(n >> 8) | 0x80, n & 0xff];
  if (n < 0x200000) return [(n >> 16) | 0xc0, (n >> 8) & 0xff, n & 0xff];
  if (n < 0x10000000) return [(n >>> 24) | 0xe0, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  return [0xf0, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}
function encSentence(words) {
  const te = new TextEncoder(); const out = [];
  for (const w of words) { const b = te.encode(w); out.push(...encLen(b.length), ...b); }
  out.push(0); return new Uint8Array(out);
}
class RouterOS {
  constructor(env) { this.env = env; this.buf = new Uint8Array(0); }
  async open() {
    const host = this.env.MIKROTIK_HOST;
    if (!host) throw new Error('MIKROTIK_HOST não configurado');
    this.sock = connect({ hostname: host, port: parseInt(this.env.MIKROTIK_PORT || '8728') });
    this.w = this.sock.writable.getWriter(); this.r = this.sock.readable.getReader();
    await this.cmd(['/login', `=name=${this.env.MIKROTIK_USER || 'admin'}`, `=password=${this.env.MIKROTIK_PASSWORD || ''}`]);
    return this;
  }
  async need(n) {
    while (this.buf.length < n) {
      const { value, done } = await this.r.read();
      if (done) throw new Error('Mikrotik fechou a conexão');
      const nb = new Uint8Array(this.buf.length + value.length); nb.set(this.buf); nb.set(value, this.buf.length); this.buf = nb;
    }
  }
  async take(n) { await this.need(n); const v = this.buf.slice(0, n); this.buf = this.buf.slice(n); return v; }
  async readLen() {
    const b = (await this.take(1))[0];
    if ((b & 0x80) === 0) return b;
    if ((b & 0xc0) === 0x80) { const x = await this.take(1); return ((b & 0x3f) << 8) | x[0]; }
    if ((b & 0xe0) === 0xc0) { const x = await this.take(2); return ((b & 0x1f) << 16) | (x[0] << 8) | x[1]; }
    if ((b & 0xf0) === 0xe0) { const x = await this.take(3); return ((b & 0x0f) << 24) | (x[0] << 16) | (x[1] << 8) | x[2]; }
    const x = await this.take(4); return (x[0] << 24) | (x[1] << 16) | (x[2] << 8) | x[3];
  }
  async readSentence() {
    const td = new TextDecoder(); const words = [];
    for (;;) { const n = await this.readLen(); if (n === 0) return words; words.push(td.decode(await this.take(n))); }
  }
  // Envia um comando e devolve as linhas (!re) como objetos
  async cmd(words) {
    await this.w.write(encSentence(words));
    const out = []; let erro = null;
    for (;;) {
      const s = await this.readSentence(); const tipo = s[0];
      const obj = {}; for (const w of s.slice(1)) { const m = w.match(/^=([^=]+)=(.*)$/s); if (m) obj[m[1]] = m[2]; }
      if (tipo === '!re') out.push(obj);
      else if (tipo === '!trap') erro = obj.message || 'erro do Mikrotik';
      else if (tipo === '!fatal') throw new Error(s.slice(1).join(' ') || 'fatal');
      else if (tipo === '!done') { if (erro) throw new Error(erro); return out; }
    }
  }
  close() { try { this.sock?.close() } catch {} }
}
async function comMikrotik(env, fn) {
  const mk = new RouterOS(env);
  const t = new Promise((_, rej) => setTimeout(() => rej(new Error('Mikrotik: tempo esgotado')), 10000));
  try { await Promise.race([mk.open(), t]); return await Promise.race([fn(mk), t]); }
  finally { mk.close(); }
}
const mkCriarUsuario = (env, { username, password, minutos, mac }) => comMikrotik(env, mk => mk.cmd(['/ip/hotspot/user/add', `=name=${username}`, `=password=${password}`, '=profile=default', `=limit-uptime=${minutos}m`, `=comment=WiFiAqui-${Date.now()}`, ...(mac ? [`=mac-address=${mac}`] : [])]));
const mkLogin = (env, { username, password, ip }) => comMikrotik(env, mk => mk.cmd(['/ip/hotspot/active/login', `=user=${username}`, `=password=${password}`, `=ip=${ip}`]));
async function mkAtivos(env) {
  try { const a = await comMikrotik(env, mk => mk.cmd(['/ip/hotspot/active/print'])); return a.map(c => ({ usuario: c.user, ip: c.address, mac: c['mac-address'], uptime: c.uptime, sessao: c['session-time-left'] })); }
  catch { return []; }
}
const mkRemover = (env, nome) => comMikrotik(env, async mk => { const u = await mk.cmd(['/ip/hotspot/user/print', `?name=${nome}`]); if (u[0]) await mk.cmd(['/ip/hotspot/user/remove', `=.id=${u[0]['.id']}`]); });
async function mkStatus(env) { try { const i = await comMikrotik(env, mk => mk.cmd(['/system/identity/print'])); return { conectado: true, nome: i[0]?.name } } catch (e) { return { conectado: false, erro: e.message } } }

// ---------------- Util ----------------
const agora = () => new Date().toISOString();
// dia/mês no fuso de São Paulo (UTC-3, sem horário de verão): o "hoje" do painel não vira às 21h
const locDia = iso => { const t = new Date(iso).getTime(); return Number.isFinite(t) ? new Date(t - 3 * 3600e3).toISOString().slice(0, 10) : ''; };
const hoje = () => locDia(agora());
const mes = () => hoje().slice(0, 7);
const ipDe = req => req.headers.get('CF-Connecting-IP') || null;
async function corpo(req) {
  const ct = req.headers.get('content-type') || '';
  if (ct.includes('application/json')) return req.json().catch(() => ({}));
  if (ct.includes('form')) { const f = await req.formData(); return Object.fromEntries(f.entries()); }
  return {};
}
async function portal(req, env) {
  const u = new URL(req.url);
  return env.ASSETS.fetch(new Request(u.origin + '/portal-cliente.html'));
}

// ---------------- Segurança: confirma o pagamento na própria InfinitePay ----------------
async function confirmarPagamento(env, body) {
  const { order_nsu, transaction_nsu, invoice_slug } = body || {};
  if (!order_nsu || !transaction_nsu || !invoice_slug) return 'nao_pago';
  try {
    const r = await fetch('https://api.checkout.infinitepay.io/payment_check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: env.INFINITEPAY_HANDLE, order_nsu, transaction_nsu, slug: invoice_slug }),
    });
    if (r.status >= 400 && r.status < 500 && r.status !== 429) return 'nao_pago';
    if (!r.ok) return 'indefinido';
    const d = await r.json().catch(() => null);
    if (!d || typeof d.paid !== 'boolean') return 'indefinido';
    return d.success !== false && d.paid ? 'pago' : 'nao_pago';
  } catch (e) { console.error('payment_check', e.message); return 'indefinido'; }
}

// ---------------- Pix próprio (Mercado Pago): sem checkout externo e sem código por SMS ----------------
const MP = 'https://api.mercadopago.com';
const mpHeaders = (env, extra = {}) => ({ 'Authorization': 'Bearer ' + env.MERCADOPAGO_TOKEN, 'Content-Type': 'application/json', ...extra });
function dadosCliente(o) {
  const mac = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(o.mac || '') ? o.mac.toUpperCase() : null;
  const ip = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(\.\d{1,3})?$/.test(o.ip || '') ? o.ip : null;
  return { mac_cliente: mac, ip_cliente: ip, cliente_nome: String(o.nome || '').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 60), cliente_celular: String(o.cel || '').replace(/\D/g, '').slice(0, 13) };
}
async function mpPagamento(env, id) { const r = await fetch(`${MP}/v1/payments/${encodeURIComponent(id)}`, { headers: mpHeaders(env) }); if (!r.ok) throw new Error('mp ' + r.status); return r.json(); }
// Confere no Mercado Pago (fonte da verdade): aprovado, da venda certa e com o valor certo. Só então libera.
async function conferirPix(env, venda) {
  if (!venda?.mp_id || venda.status !== 'pendente') return false;
  const d = await mpPagamento(env, venda.mp_id).catch(e => (console.error('mp', e.message), null));
  if (!d || d.status !== 'approved' || d.external_reference !== venda.id || Math.round(d.transaction_amount * 100) !== Math.round(venda.valor)) return false;
  await processarPagamento({ order_nsu: venda.id, items: [] }, env, 'pago');
  return true;
}

// ---------------- Webhook ----------------
async function processarPagamento(body, env, confirmado) {
  const { order_nsu, items } = body || {};
  if (!order_nsu) return;
  await vListar(env); // garante que o DO já recebeu as vendas antigas do Gist
  let venda = (await vOp(env, 'buscar', { id: order_nsu })).venda;
  for (let t = 0; !venda && t < 2; t++) { await new Promise(r => setTimeout(r, 2000)); venda = (await vOp(env, 'buscar', { id: order_nsu })).venda; }
  if (!venda) { // venda sumiu do registro: reconstrói pela descrição da cobrança (plano, IP, MAC, nome e celular vão nela) para o pagamento nunca se perder
    const d0 = items?.[0]?.description || ''; const nomePl = d0.match(/WiFi Aqui \| ([^(|]+?)\s*\(/)?.[1]?.trim();
    const pl0 = nomePl ? (await lerPlanos(env)).find(p => p.nome === nomePl) : null;
    if (pl0) { venda = { id: order_nsu, plano_id: pl0.id, mac_cliente: d0.match(/MAC:([^|]+)/)?.[1]?.trim() || null, cliente_nome: d0.match(/NOME:([^|]+)/)?.[1]?.trim() || null, cliente_celular: d0.match(/CEL:([^|]+)/)?.[1]?.trim() || null, ip_cliente: d0.match(/IP:([^|]+)/)?.[1]?.trim() || null, valor: pl0.preco, status: 'pendente', payment_id: order_nsu, criado_em: agora(), reconstruida: true }; await vOp(env, 'criar', { venda }); }
  }
  if (!venda) { await telegram(env, `⚠️ WiFi Aqui: aviso de pagamento para venda desconhecida (${order_nsu}). Se o valor caiu, libere manualmente.`); return; }
  if (venda.status === 'pago') return;
  const conf = confirmado || await confirmarPagamento(env, body);
  if (conf === 'nao_pago') {
    console.warn('Webhook recusado (pagamento não confirmado na InfinitePay)', order_nsu);
    await telegram(env, `⚠️ WiFi Aqui: aviso de pagamento RECUSADO (não confirmado na InfinitePay)\nVenda: ${order_nsu}\nSe o valor caiu na sua conta, libere o acesso manualmente.`);
    return;
  }
  const desc = items?.[0]?.description || '';
  const ipDesc = desc.match(/IP:([^|]+)/)?.[1]?.trim() || null;
  const macDesc = desc.match(/MAC:([^|]+)/)?.[1]?.trim() || null;
  const planos = await lerPlanos(env);
  const plano = planos.find(p => p.id === venda.plano_id);
  if (!plano) return;

  const macFinal = (venda.mac_cliente || macDesc || '').toUpperCase();
  const username = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(macFinal) ? macFinal : `wa_${Date.now()}`; // por MAC: reconecta sozinho
  const password = username === macFinal ? '' : crypto.randomUUID().slice(0, 8);
  // "Reserva" atômica da venda: webhook e retorno do checkout chegam quase juntos, só um deles segue (sem avisar nem liberar em dobro)
  const reserva = await vOp(env, 'pagar', { id: order_nsu, patch: { status: 'pago', mikrotik_user: username, mikrotik_senha: password, minutos: plano.minutos, mac_cliente: venda.mac_cliente || macDesc, ip_cliente: venda.ip_cliente || ipDesc, liberado: false, inicio_sessao: agora() } });
  if (reserva.ja) return;
  // Liberação: se o Mikrotik estiver acessível direto (MIKROTIK_HOST), libera na hora;
  // senão (Starlink/4G), o próprio Mikrotik busca na próxima sincronização (/mikrotik/sync, ~5s).
  if (env.MIKROTIK_HOST) {
    try {
      await mkCriarUsuario(env, { username, password, minutos: plano.minutos, mac: venda.mac_cliente || macDesc });
      const ip = venda.ip_cliente || ipDesc;
      if (ip && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) await mkLogin(env, { username, password, ip }).catch(e => console.error('mk login', e.message));
      await vOp(env, 'liberar', { ids: [order_nsu.slice(0, 8)] });
    } catch (e) { console.error('Mikrotik direto falhou (vai pela sincronização):', e.message); }
  }
  await vEspelhar(env);
  await telegram(env, ['💳 NOVA VENDA — WiFi Aqui!', `📶 Plano: ${plano.nome} (${plano.minutos}min)${venda.metodo === 'pix' ? ' — Pix' : ''}`, `💰 Valor: R$${(venda.valor / 100).toFixed(2)}`,
    venda.cliente_nome ? `👤 Nome: ${venda.cliente_nome}` : '', venda.cliente_celular ? `📱 Celular: ${venda.cliente_celular}` : '',
    `🔌 MAC: ${venda.mac_cliente || 'N/A'}`, `🌐 IP: ${venda.ip_cliente || 'N/A'}`, conf === 'indefinido' ? '⚠️ Não consegui confirmar na InfinitePay agora — confira se o valor caiu.' : ''].filter(Boolean).join('\n'));
}

// ---------------- Rede ao vivo ----------------
async function lerRedeCfg(env) { try { const t = await arquivo(env, await gist(env), 'rede.json'); return mesclarConfig(t ? JSON.parse(t) : {}); } catch { return mesclarConfig({}); } }
const rede = env => env.REDE.get(env.REDE.idFromName('principal'));
async function redeChamar(env, caminho, corpo) {
  const r = await rede(env).fetch('https://rede' + caminho, corpo ? { method: 'POST', body: JSON.stringify(corpo) } : {});
  return r.json();
}
const ALERTA_PAUSA = 15 * 60 * 1000;

export class Rede extends DurableObject {
  async estado() { const s = (await this.ctx.storage.get('s')) || {}; return { hist: [], bytes: {}, alertas: {}, remover: [], ativos: [], sessoes: {}, ...s, sessoes: s.sessoes || {} }; }
  async fetch(req) {
    const u = new URL(req.url); let s = await this.estado();
    const resp = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
    if (u.pathname === '/amostra') {
      const { metr, cfg, agora, novos = [] } = await req.json();
      // velocidade medida da Starlink (teste do Mikrotik) vira a capacidade de referência
      if (metr.st > 0) { s.velocidadeAnterior = s.velocidade || null; s.velocidade = { bps: metr.st, t: agora }; /* guarda só a última e a anterior */ s.capBps = Math.max(s.capBps || 0, metr.st, 10e6); /* o teste do Mikrotik só pode aumentar a capacidade, nunca reduzir */ s.testarAgora = false; }
      const d = decidir(metr, cfg, { capBps: s.capBps, modo: s.modo, seg: s.t ? Math.min(120, Math.max(1, (agora - s.t) / 1000)) : 20 });
      // backup de quem está conectado: registra novos acessos e conta o tempo usado (só com internet funcionando)
      for (const nv of novos) if (!s.sessoes[nv.usuario]) s.sessoes[nv.usuario] = { id: nv.id, senha: nv.senha, total: nv.total, usado: 0, ip: nv.ip, mac: nv.mac, criado: agora };
      const reiniciou = !!s.up && metr.up > 0 && metr.up < s.up; // uptime do Mikrotik voltou a zero = religou
      const ct = contabilizar(s.sessoes, metr.users, { agora, anteriorT: s.t, reiniciou });
      const seg = s.t ? Math.min(120, Math.max(5, (agora - s.t) / 1000)) : 20;
      const top = topConsumo(metr.users, s.bytes, seg);
      const alertas = []; const pode = k => cfg.alertas !== false && (!s.alertas[k] || agora - s.alertas[k] > ALERTA_PAUSA);
      if (s.offlineAvisado) alertas.push('✅ WiFi Aqui: Mikrotik voltou a se comunicar.');
      if ((reiniciou || ct.queda) && ct.restaurar.length) alertas.push(`🔄 WiFi Aqui: ${reiniciou ? 'Mikrotik reiniciou (queda de energia?)' : 'internet voltou'} — restaurando ${ct.restaurar.length} acesso(s) com o tempo que faltava.`);
      const minTeste = +cfg.testeVelocidadeMin || 0;
      const medir = s.testarAgora || (minTeste > 0 && d.uso < 60 && (!s.ultimoTeste || agora - s.ultimoTeste > minTeste * 60_000));
      if (medir) s.ultimoTeste = agora;
      if (d.modo === 'saturado' && s.modo !== 'saturado' && pode('sat')) { alertas.push(`🔥 WiFi Aqui: internet SATURADA (${d.uso}% de ~${Math.round(d.capBps / 1e6)} Mbps) com ${d.n} pessoas. Limite igual de ${fmtRate(d.downBps)}bps para todos.`); s.alertas.sat = agora; }
      if (d.faixa >= 2 && d.faixa > (s.faixa ?? 0) && pode('faixa')) { alertas.push(`👥 WiFi Aqui: ${d.n} pessoas conectadas — faixa ${d.faixa + 1} (mais restrita).`); s.alertas.faixa = agora; }
      const remover = [...new Set([...(s.remover || []), ...ct.expirados])];
      s = { ...s, ...d, t: agora, up: metr.up || s.up, txBps: +metr.txBps || 0, top, offlineAvisado: false, remover: [], ultimaQueda: (reiniciou || ct.queda) ? { t: agora, tipo: reiniciou ? 'energia' : 'internet', restaurados: ct.restaurar.length } : s.ultimaQueda,
        ativos: metr.users.map(x => ({ usuario: x.user, ip: x.ip, mac: x.mac, totalMB: +(x.bout / 1e6).toFixed(1) })),
        bytes: Object.fromEntries(metr.users.map(x => [x.user, x.bout])),
        hist: [...(s.hist || []), { t: agora, n: d.n, rx: d.rxBps, down: d.downBps, modo: d.modo, perda: metr.perda, ping: metr.ping }].slice(-360) };
      s.qualidade = qualidade(s.hist);
      if (s.qualidade.estado === 'instavel' && pode('inst')) { alertas.push(`📉 WiFi Aqui: conexão INSTÁVEL — perda de ${s.qualidade.perda}%${s.qualidade.ping ? `, ping ${s.qualidade.ping} ms` : ''}. Verifique a Starlink (obstrução/cabo).`); s.alertas.inst = agora; }
      await this.ctx.storage.put('s', s);
      return resp({ decisao: d, alertas, remover, restaurar: ct.restaurar, medir });
    }
    if (u.pathname.startsWith('/vendas/')) { // vendas: leitura e gravação atômicas (cada chamada roda sozinha, sem corrida)
      const op = u.pathname.slice(8); const b = await req.json().catch(() => ({})); let v = await this.ctx.storage.get('vendas');
      if (op === 'listar') return resp({ semeado: v !== undefined, vendas: v || [] });
      if (op === 'semear') { if (v === undefined) await this.ctx.storage.put('vendas', (b.vendas || []).slice(-500)); return resp({ ok: true }); }
      v = v || [];
      if (op === 'buscar') return resp({ venda: v.find(x => x.id === b.id) || null });
      if (op === 'criar') { if (!v.some(x => x.id === b.venda.id)) { v.push(b.venda); await this.ctx.storage.put('vendas', v.slice(-500)); } return resp({ ok: true }); }
      if (op === 'pagar') { const i = v.findIndex(x => x.id === b.id); if (i < 0) return resp({ nao_achou: true }); if (v[i].status === 'pago') return resp({ ja: true }); v[i] = { ...v[i], ...b.patch }; await this.ctx.storage.put('vendas', v); return resp({ ok: true, venda: v[i] }); }
      if (op === 'liberar') { let mudou = 0; v = v.map(x => (b.ids || []).includes(x.id.slice(0, 8)) && !x.liberado ? (mudou++, { ...x, liberado: true, liberado_em: agora(), inicio_sessao: agora() }) : x); if (mudou) await this.ctx.storage.put('vendas', v); return resp({ mudou }); }
      return resp({ erro: 'op?' });
    }
    if (u.pathname === '/testar') { s.testarAgora = true; await this.ctx.storage.put('s', s); return resp({ ok: true }); }
    if (u.pathname === '/remover') { const { usuario } = await req.json(); s.remover = [...new Set([...(s.remover || []), usuario])]; await this.ctx.storage.put('s', s); return resp({ ok: true }); }
    if (u.pathname === '/checar') {
      const { agora } = await req.json(); const parado = s.t ? agora - s.t : 0;
      if (s.t && parado > 2 * 60 * 1000 && parado < 6 * 3600 * 1000 && !s.offlineAvisado) { s.offlineAvisado = true; await this.ctx.storage.put('s', s); return resp({ avisar: Math.round(parado / 60000) }); }
      return resp({ avisar: 0 });
    }
    const { bytes, alertas, remover, sessoes, ...publico } = s;
    const acessos = Object.entries(sessoes || {}).map(([nome, x]) => ({ usuario: nome, ip: x.ip, mac: x.mac, restaMin: Math.max(0, Math.round((x.total - (x.usado || 0)) / 60)), totalMin: Math.round(x.total / 60), visto: x.visto })).sort((a, b) => (b.visto || 0) - (a.visto || 0));
    return resp({ ...publico, acessos, online: !!s.t && Date.now() - s.t < 90_000 });
  }
}

// Mikrotik → servidor a cada ~20s (funciona atrás de Starlink/4G: é o Mikrotik que chama)
async function sincronizar(req, env, ctx, url) {
  if (!env.MIKROTIK_TOKEN || url.searchParams.get('token') !== env.MIKROTIK_TOKEN) return new Response('ERRO token\n', { status: 401 });
  const q = new URLSearchParams(await req.text());
  const metr = { n: +q.get('n') || 0, rxBps: +q.get('rx') || 0, txBps: +q.get('tx') || 0, up: segundosUptime(q.get('up')), st: +q.get('st') || 0,
    perda: q.has('pr') ? Math.max(0, Math.min(100, Math.round((3 - (+q.get('pr') || 0)) / 3 * 100))) : null, ping: +q.get('lat') || null, users: lerUsuarios(q.get('users')) };
  const okIds = (q.get('ok') || '').split(',').map(x => x.trim()).filter(Boolean);
  const cfg = await lerRedeCfg(env);
  const vendas = await lerVendas(env);
  const limitePend = Date.now() - 6 * 3600 * 1000;
  const pendentes = vendas.filter(v => v.status === 'pago' && !v.liberado && v.mikrotik_user && new Date(v.inicio_sessao || v.criado_em).getTime() > limitePend && !okIds.includes(v.id.slice(0, 8)));
  const novos = pendentes.map(v => ({ id: v.id.slice(0, 8), usuario: v.mikrotik_user, senha: v.mikrotik_senha || '', total: (v.minutos || 60) * 60, ip: v.ip_cliente || null, mac: v.mac_cliente || null }));
  const r = await redeChamar(env, '/amostra', { metr, cfg, agora: Date.now(), novos });

  if (okIds.length) { // o Mikrotik confirmou que liberou: o tempo do cliente passa a contar daqui
    const r2 = await vOp(env, 'liberar', { ids: okIds }).catch(e => (console.error('liberar', e.message), { mudou: 0 }));
    if (r2.mudou) ctx.waitUntil(vEspelhar(env));
  }
  // ADD <id> <usuario> <senha|-> <segundos> <ip|-> <mac|->  (cria ou devolve o tempo que faltava)
  const linhas = ['OK', `RATE ${r.decisao.downBps} ${r.decisao.upBps} ${r.decisao.modo} ${r.decisao.faixa + 1}`];
  const add = (id, u, pw, seg, ip, mac) => linhas.push(['ADD', id, u, pw || '-', Math.max(60, Math.round(seg)), ip || '-', mac || '-'].join(' '));
  for (const v of novos.slice(0, 8)) add(v.id, v.usuario, v.senha, v.total, v.ip, v.mac);
  for (const x of (r.restaurar || []).slice(0, 40)) if (!novos.some(v => v.usuario === x.nome)) add(x.id || '-', x.nome, x.senha, x.resta, x.ip, x.mac);
  if (r.medir) linhas.push('SPEED');
  for (const u of r.remover || []) linhas.push(`DEL ${u}`);
  linhas.push('END');
  if (r.alertas?.length) ctx.waitUntil(Promise.all(r.alertas.map(a => telegram(env, a))));
  return new Response(linhas.join('\n') + '\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

// ---------------- Rotas ----------------
export default {
  async scheduled(ev, env, ctx) {
    const r = await redeChamar(env, '/checar', { agora: Date.now() }).catch(() => ({}));
    if (r.avisar) await telegram(env, `⚠️ WiFi Aqui: o Mikrotik está sem se comunicar há ${r.avisar} min (internet caiu ou equipamento desligado?).`);
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url); const p = url.pathname.replace(/\/+$/, '') || '/'; const m = req.method;
    if (m === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      // Portal
      if (p === '/' || p === '/portal' || p === '/portal/sucesso') {
        if (m === 'POST') { // vindo do login.html do Mikrotik: guarda mac/ip na URL
          const b = await corpo(req); const q = new URLSearchParams();
          if (b.mac) q.set('mac', b.mac); if (b.ip) q.set('ip', b.ip);
          return Response.redirect(`${url.origin}/portal${q.toString() ? '?' + q : ''}`, 303);
        }
        // Segunda via de confirmação: a InfinitePay volta ao portal com os dados do pagamento (caso o webhook falhe)
        if (p === '/portal/sucesso' && url.searchParams.get('order_nsu') && (url.searchParams.get('transaction_nsu') || url.searchParams.get('slug'))) {
          const q = url.searchParams;
          ctx.waitUntil(processarPagamento({ order_nsu: q.get('order_nsu'), transaction_nsu: q.get('transaction_nsu'), invoice_slug: q.get('slug') || q.get('invoice_slug'), items: [] }, env).catch(e => console.error('retorno', e.message)));
        }
        return portal(req, env);
      }
      if (p === '/portal/mikrotik-login')
        return new Response(`<html><head><meta charset="utf-8"><title>WiFi Aqui</title></head><body><script>location.replace("${url.origin}/portal?mac=$(mac-esc)&ip=$(ip)&lg="+encodeURIComponent("$(link-login-only)"));</script><noscript><meta http-equiv="refresh" content="0;url=${url.origin}/portal?mac=$(mac-esc)&ip=$(ip)"></noscript></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      // Página de status do hotspot (quem já tem internet e digita http://wifi.aqui): volta ao portal do cliente
      if (p === '/portal/mikrotik-status')
        return new Response(`<html><head><meta charset="utf-8"><title>WiFi Aqui</title></head><body><script>location.replace("${url.origin}/portal?mac="+encodeURIComponent("$(mac)")+"&ip="+encodeURIComponent("$(ip)"));</script></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      // Pagamento em andamento deste aparelho (últimos 15 min): o portal retoma a tela mesmo em outro navegador
      if (p === '/portal/pendente') {
        const mac = (url.searchParams.get('mac') || '').toLowerCase();
        if (!mac) return json({ sucesso: true, venda_id: null });
        const limite = Date.now() - 10 * 60 * 1000;
        const v = (await lerVendas(env)).filter(x => (x.mac_cliente || '').toLowerCase() === mac && ['pendente', 'pago'].includes(x.status) && new Date(x.criado_em).getTime() > limite).sort((a, b) => new Date(b.criado_em) - new Date(a.criado_em))[0];
        return json({ sucesso: true, venda_id: v ? v.id : null, status: v ? v.status : null, url: v && v.status === 'pendente' ? (v.url_checkout || null) : null, metodo: v?.metodo || 'checkout' });
      }
      if (p === '/portal/historico') {
        const mac = (url.searchParams.get('mac') || '').toLowerCase();
        if (!mac) return json({ sucesso: true, compras: [] });
        const planos = await lerPlanos(env);
        const compras = (await lerVendas(env)).filter(x => (x.mac_cliente || '').toLowerCase() === mac && x.status === 'pago').sort((a, b) => b.criado_em.localeCompare(a.criado_em)).slice(0, 10).map(x => { const pl = planos.find(y => y.id === x.plano_id); return { id: x.id.slice(0, 8), plano: pl?.nome || '', minutos: pl?.minutos || 0, valor: x.valor, status: x.status, criado_em: x.criado_em, inicio_sessao: x.inicio_sessao || null }; });
        return json({ sucesso: true, compras });
      }
      if (p === '/portal/planos') return json({ sucesso: true, pix: !!env.MERCADOPAGO_TOKEN, planos: (await lerPlanos(env, true)).filter(x => x.ativo) });
      // Pix: cria a cobrança no Mercado Pago e devolve o QR / copia-e-cola
      if (p === '/portal/pix' && m === 'POST') {
        if (!env.MERCADOPAGO_TOKEN) return json({ sucesso: false, erro: 'Pix indisponível' }, 503);
        const b = await corpo(req); const plano = (await lerPlanos(env, true)).find(x => x.id === b.plano);
        if (!plano) return json({ sucesso: false, erro: 'Plano não encontrado' }, 400);
        const c = dadosCliente(b); const vendaId = crypto.randomUUID();
        const exp = new Date(Date.now() + 30 * 60e3 - 3 * 3600e3).toISOString().replace('Z', '-03:00');
        const r = await fetch(MP + '/v1/payments', { method: 'POST', headers: mpHeaders(env, { 'X-Idempotency-Key': vendaId }), body: JSON.stringify({ transaction_amount: +(plano.preco / 100).toFixed(2), description: `WiFi Aqui ${plano.nome} (${plano.minutos}min)`, payment_method_id: 'pix', external_reference: vendaId, notification_url: `${url.origin}/webhook/mercadopago`, date_of_expiration: exp, payer: { email: 'cliente@wifiaqui.com', first_name: c.cliente_nome || 'Cliente' } }) });
        const d = await r.json().catch(() => ({})); const td = d.point_of_interaction?.transaction_data;
        if (!r.ok || !td?.qr_code) { console.error('MercadoPago', r.status, JSON.stringify(d).slice(0, 400)); return json({ sucesso: false, erro: 'Erro ao gerar o Pix', detalhe: d.message || ('HTTP ' + r.status) }, 502); }
        await vListar(env);
        await vOp(env, 'criar', { venda: { id: vendaId, plano_id: plano.id, ...c, valor: plano.preco, status: 'pendente', metodo: 'pix', mp_id: String(d.id), pix_codigo: td.qr_code, criado_em: agora() } });
        ctx.waitUntil(vEspelhar(env));
        return json({ sucesso: true, venda_id: vendaId, qr_code: td.qr_code, qr_base64: td.qr_code_base64 || null, valor: plano.preco, plano: plano.nome, minutos: plano.minutos });
      }
      // volta à tela do Pix pendente (o cliente saiu para pagar no app do banco)
      if (p.startsWith('/portal/pix/') && m === 'GET') {
        const v = (await lerVendas(env)).find(x => x.id === decodeURIComponent(p.split('/').pop()));
        if (!v || v.metodo !== 'pix' || v.status !== 'pendente') return json({ sucesso: false }, 404);
        const d = await mpPagamento(env, v.mp_id).catch(() => null); const td = d?.point_of_interaction?.transaction_data;
        return json({ sucesso: true, venda_id: v.id, qr_code: td?.qr_code || v.pix_codigo, qr_base64: td?.qr_code_base64 || null, valor: v.valor });
      }
      if (p === '/webhook/mercadopago' && m === 'POST') {
        const b = await req.json().catch(() => ({})); const id = b?.data?.id || url.searchParams.get('data.id') || url.searchParams.get('id');
        if (id && env.MERCADOPAGO_TOKEN) ctx.waitUntil((async () => { const d = await mpPagamento(env, id); const v = (await lerVendas(env)).find(x => x.id === d.external_reference); await conferirPix(env, v); })().catch(e => console.error('webhook mp', e.message)));
        return json({ success: true });
      }
      if ((p === '/portal/iniciar-pagamento' && m === 'POST') || (p === '/portal/ir' && m === 'GET')) {
        const irLink = p === '/portal/ir'; const q = url.searchParams;
        const { plano_id, mac_cliente: mac_cliente0, ip_cliente: ip_cliente0, cliente_nome: cliente_nome0, cliente_celular: cliente_celular0 } = irLink ? { plano_id: q.get('plano'), mac_cliente: q.get('mac'), ip_cliente: q.get('ip'), cliente_nome: q.get('nome'), cliente_celular: q.get('cel') } : await corpo(req);
        // dados vindos do aparelho: validados (vão para o Mikrotik e para o Telegram)
        const mac_cliente = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(mac_cliente0 || '') ? mac_cliente0.toUpperCase() : null;
        const ip_cliente = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(\.\d{1,3})?$/.test(ip_cliente0 || '') ? ip_cliente0 : null;
        const cliente_nome = String(cliente_nome0 || '').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 60);
        const cliente_celular = String(cliente_celular0 || '').replace(/\D/g, '').slice(0, 13);
        const plano = (await lerPlanos(env, true)).find(x => x.id === plano_id); // sempre o plano mais recente do admin
        if (!plano) return json({ sucesso: false, erro: 'Plano não encontrado' }, 400);
        const vendaId = crypto.randomUUID(); const ip = ip_cliente || ipDe(req);
        const payload = {
          handle: env.INFINITEPAY_HANDLE, redirect_url: `${url.origin}/portal/sucesso?venda=${vendaId}`, webhook_url: `${url.origin}/webhook/infinitepay`, order_nsu: vendaId,
          customer: { name: cliente_nome || 'Cliente WiFi', email: 'cliente@wifiaqui.com', phone_number: cliente_celular || '47900000000' },
          // endereço pré-preenchido (serviço digital, sem entrega); com INFINITEPAY_API_KEY o checkout nem pede endereço
          address: { cep: '01310100', street: 'Avenida Paulista', number: '1000', neighborhood: 'Bela Vista', city: 'São Paulo', state: 'SP', complement: '' },
          ...(env.INFINITEPAY_API_KEY ? { options: { require_delivery_address: false } } : {}),
          items: [{ quantity: 1, price: Math.round(plano.preco), description: `WiFi Aqui | ${plano.nome} (${plano.minutos}min) | IP:${ip || ''} | MAC:${mac_cliente || ''} | NOME:${(cliente_nome || '').replace(/\|/g, ' ')} | CEL:${(cliente_celular || '').replace(/\|/g, ' ')}` }],
        };
        let r, d = {};
        for (let t = 0; t < 3; t++) { // a InfinitePay às vezes falha por um instante: tenta de novo antes de desistir
          try { r = await fetch('https://api.checkout.infinitepay.io/links', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(env.INFINITEPAY_API_KEY ? { 'X-Api-Key': env.INFINITEPAY_API_KEY } : {}) }, body: JSON.stringify(payload) }); d = await r.json().catch(() => ({})); } catch (e) { r = null; d = { erro_rede: e.message }; }
          if (r && r.ok && d.url) break; console.error('InfinitePay tentativa', t + 1, r && r.status, JSON.stringify(d)); await new Promise(x => setTimeout(x, 700));
        }
        if (!r || !r.ok || !d.url) { console.error('InfinitePay', JSON.stringify(d)); return json({ sucesso: false, erro: 'Erro ao processar pagamento', detalhe: (d && (d.message || d.error || d.erro)) || (r ? 'HTTP ' + r.status : 'sem resposta'), preco_centavos: Math.round(plano.preco) }, 500); }
        await vListar(env);
        const nova = { id: vendaId, plano_id: plano.id, mac_cliente: mac_cliente || null, ip_cliente: ip, cliente_nome: cliente_nome || null, cliente_celular: cliente_celular || null, valor: plano.preco, status: 'pendente', payment_id: vendaId, url_checkout: d.url, criado_em: agora() };
        await vOp(env, 'criar', { venda: nova }); ctx.waitUntil(vEspelhar(env));
        if (irLink) { const lg = q.get('lg') || ''; const destino = (mac_cliente && /^http:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|wifi\.aqui)(:\d+)?\//.test(lg + '/')) ? lg + '?username=' + encodeURIComponent('T-' + mac_cliente) + '&dst=' + encodeURIComponent(d.url) : d.url; return new Response(null, { status: 302, headers: { Location: destino } }); }
        return json({ sucesso: true, url_pagamento: d.url, venda_id: vendaId, plano: { nome: plano.nome, minutos: plano.minutos, preco: plano.preco } });
      }
      if (p.startsWith('/portal/status/')) {
        const id = decodeURIComponent(p.split('/').pop());
        let v = (await lerVendas(env)).find(x => x.id === id);
        if (!v) return json({ sucesso: false, erro: 'Venda não encontrada' }, 404);
        if (v.metodo === 'pix' && v.status === 'pendente' && env.MERCADOPAGO_TOKEN && await conferirPix(env, v).catch(() => false)) v = (await lerVendas(env)).find(x => x.id === id) || v;
        const pl = (await lerPlanos(env)).find(x => x.id === v.plano_id);
        return json({ sucesso: true, status: v.status, pago: v.status === 'pago', plano_id: v.plano_id, plano_minutos: pl?.minutos || 60, plano_nome: pl?.nome || '', liberado: !!v.liberado, inicio_sessao: v.liberado ? (v.liberado_em || v.inicio_sessao) : null });
      }
      // Webhook
      if (p === '/webhook/infinitepay' && m === 'POST') {
        const b = await req.json().catch(() => ({})); console.log('Webhook', JSON.stringify(b));
        ctx.waitUntil(processarPagamento(b, env).catch(e => console.error('webhook', e.message)));
        return json({ success: true });
      }
      // Sync / health
      if (p === '/mikrotik/sync' && m === 'POST') return sincronizar(req, env, ctx, url);
      if (p === '/health') return json({ status: 'online', servico: 'WiFi Aqui', versao: VERSAO, token_ok: !!env.GITHUB_TOKEN, checkout_api_key: !!env.INFINITEPAY_API_KEY });
      // Admin
      if (p.startsWith('/admin')) {
        const senha = req.headers.get('x-admin-password') || url.searchParams.get('senha');
        if (!env.ADMIN_PASSWORD || senha !== env.ADMIN_PASSWORD) return json({ erro: 'Não autorizado' }, 401);
        if (p === '/admin/dashboard') {
          const [ativos0, vendas, estado] = await Promise.all([env.MIKROTIK_HOST ? mkAtivos(env) : null, lerVendas(env), redeChamar(env, '/estado').catch(() => ({}))]);
          const planosAdm = await lerPlanos(env);
          // cada cliente conectado ganha: plano, nome/celular, tempo total e quanto falta
          const ativos = (ativos0 || estado.ativos || []).map(c => {
            const ac = (estado.acessos || []).find(a => a.usuario === c.usuario || (a.mac && c.mac && a.mac.toUpperCase() === c.mac.toUpperCase()));
            const ven = vendas.filter(v => v.status === 'pago' && (v.mikrotik_user === c.usuario || (v.mac_cliente && c.mac && v.mac_cliente.toUpperCase() === c.mac.toUpperCase()))).sort((x, y) => (y.criado_em || '').localeCompare(x.criado_em || ''))[0];
            const pl = ven && planosAdm.find(x => x.id === ven.plano_id);
            const teste = /^T-/.test(c.usuario || '');
            return { ...c, plano: teste ? 'Teste grátis' : (pl?.nome || null), cliente_nome: ven?.cliente_nome || null, cliente_celular: ven?.cliente_celular || null, restaMin: ac ? ac.restaMin : null, totalMin: ac ? ac.totalMin : (pl?.minutos || null) };
          });
          const pagas = vendas.filter(v => v.status === 'pago');
          const de = pref => pagas.filter(v => locDia(v.criado_em).startsWith(pref));
          return json({ sucesso: true, resumo: { vendas_hoje: de(hoje()).length, receita_hoje: de(hoje()).reduce((s, v) => s + (v.valor || 0), 0), vendas_mes: de(mes()).length, receita_mes: de(mes()).reduce((s, v) => s + (v.valor || 0), 0), total_vendas: pagas.length, clientes_ativos: ativos.length },
            clientes_ativos: ativos, vendas_hoje: vendas.filter(v => locDia(v.criado_em).startsWith(hoje())).sort((a, b) => b.criado_em.localeCompare(a.criado_em)) });
        }
        if (p === '/admin/planos' && m === 'GET') return json({ sucesso: true, planos: await lerPlanos(env) });
        if (p === '/admin/planos' && m === 'POST') {
          const { nome, descricao, minutos, preco } = await corpo(req);
          if (!nome || !(+minutos > 0) || !(+preco >= 100)) return json({ erro: 'Dados inválidos (preço mínimo R$ 1,00)' }, 400);
          const planos = await lerPlanos(env); const id = `plano-${minutos}min-${Date.now()}`;
          planos.push({ id, nome, descricao: descricao || '', minutos: +minutos, preco: Math.round(+preco), ativo: true }); await salvarPlanos(env, planos);
          return json({ sucesso: true, id, mensagem: 'Plano criado!' });
        }
        if (p.startsWith('/admin/planos/')) {
          const id = decodeURIComponent(p.split('/').pop()); const planos = await lerPlanos(env); const i = planos.findIndex(x => x.id === id);
          if (i < 0) return json({ erro: 'Plano não encontrado' }, 404);
          if (m === 'PUT') { const b = await corpo(req); if ((b.preco !== undefined && !(+b.preco >= 100)) || (b.minutos !== undefined && !(+b.minutos > 0))) return json({ erro: 'Dados inválidos (preço mínimo R$ 1,00, tempo maior que 0)' }, 400);
            for (const k of ['nome', 'descricao', 'minutos', 'preco', 'ativo', 'popular']) if (b[k] !== undefined) planos[i][k] = (k === 'minutos' || k === 'preco') ? (k === 'preco' ? Math.round(+b[k]) : +b[k]) : (k === 'ativo' || k === 'popular') ? !!b[k] : b[k]; await salvarPlanos(env, planos); return json({ sucesso: true, mensagem: 'Plano atualizado!' }); }
          if (m === 'DELETE') { planos[i].ativo = false; await salvarPlanos(env, planos); return json({ sucesso: true, mensagem: 'Plano desativado' }); }
        }
        if (p === '/admin/vendas') { const f = url.searchParams.get('periodo') === 'mes' ? mes() : hoje(); return json({ sucesso: true, vendas: (await lerVendas(env)).filter(v => locDia(v.criado_em).startsWith(f)).sort((a, b) => b.criado_em.localeCompare(a.criado_em)) }); }
        if (p === '/admin/mikrotik/status') {
          if (env.MIKROTIK_HOST) return json({ sucesso: true, ...(await mkStatus(env)) });
          const e = await redeChamar(env, '/estado');
          return json({ sucesso: true, conectado: !!e.online, nome: e.online ? 'Mikrotik (sincronizando)' : (e.t ? 'Sem comunicação' : 'Ainda não conectado') });
        }
        if (p === '/admin/rede' && m === 'GET') { const config = await lerRedeCfg(env); return json({ sucesso: true, ssid: config.ssid || 'WiFi Aqui', estado: await redeChamar(env, '/estado'), config }); }
        if (p === '/admin/rede' && m === 'POST') { const { ssid } = await corpo(req); const cfg = { ...(await lerRedeCfg(env)), ssid: String(ssid || '').slice(0, 32) }; await salvar(env, 'rede.json', cfg); return json({ sucesso: true, mensagem: 'Nome salvo. Ele é aplicado no AX53 (o roteador Wi-Fi).' }); }
        if (p === '/admin/rede/testar' && m === 'POST') { await redeChamar(env, '/testar', {}); return json({ sucesso: true, mensagem: 'O Mikrotik mede na próxima sincronização (~20s)' }); }
        if (p === '/admin/rede/config' && m === 'PUT') { const cfg = mesclarConfig({ ...(await lerRedeCfg(env)), ...(await corpo(req)) }); await salvar(env, 'rede.json', cfg); return json({ sucesso: true, config: cfg }); }
        if (p.startsWith('/admin/clientes/') && m === 'DELETE') {
          const usuario = decodeURIComponent(p.split('/').pop());
          if (env.MIKROTIK_HOST) { try { await mkRemover(env, usuario); return json({ sucesso: true }); } catch { return json({ erro: 'Erro ao remover cliente' }, 500); } }
          await redeChamar(env, '/remover', { usuario }); return json({ sucesso: true, mensagem: 'Será removido na próxima sincronização (~20s)' });
        }
      }
      // demais arquivos estáticos de public/
      return env.ASSETS.fetch(req);
    } catch (e) { console.error('erro', p, e.message); return json({ erro: e.message }, 500); }
  },
};
