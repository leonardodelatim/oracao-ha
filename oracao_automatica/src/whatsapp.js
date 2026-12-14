// WhatsApp como "aparelho conectado". O QR Code aparece no painel do add-on.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const pino = require('pino');
const QRCode = require('qrcode');
const { PASTA_SESSAO_WA, log, esperar, aleatorio } = require('./util');

// A Baileys 7 (com suporte ao novo formato de contatos "LID" do WhatsApp) é um módulo ES,
// então é carregada com import() na primeira conexão.
let makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, BufferJSON, proto;
let prepareWAMessageMedia, generateWAMessageFromContent;
async function carregarBaileys() {
  if (makeWASocket) return;
  const b = await import('baileys');
  makeWASocket = b.makeWASocket || b.default;
  ({ useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, BufferJSON, proto,
    prepareWAMessageMedia, generateWAMessageFromContent } = b);
}

// Logger da Baileys: fica em silêncio, exceto pelos avisos de falha ao subir mídia para os
// servidores do WhatsApp, que aparecem resumidos no log do add-on (ajudam a entender falhas).
const loggerBaileys = pino({ level: 'warn' }, {
  write(linha) {
    try {
      const o = JSON.parse(linha);
      if (/uploading/i.test(o.msg || '')) {
        const motivo = String(o.trace || '').split('\n')[0].slice(0, 160);
        log(`  (servidor de mídia: ${o.msg.trim()}${motivo ? ` — ${motivo}` : ''})`);
      }
    } catch { /* ignora */ }
  },
});

// Versão do WhatsApp Web informada na conexão. Desde 01/12/2026 o WhatsApp recusa (erro 405)
// a versão publicada pela Baileys, então busca a versão atual direto do web.whatsapp.com e só
// usa a da Baileys como reserva. A última versão que funcionou fica guardada para os reinícios.
let ultimaVersao;
async function versaoWhatsApp() {
  try {
    if (fetchLatestWaWebVersion) {
      const w = await Promise.race([
        fetchLatestWaWebVersion({}),
        new Promise((_, rej) => setTimeout(() => rej(new Error('tempo esgotado')), 10000)),
      ]);
      if (w && w.version && !w.error) return (ultimaVersao = w.version);
    }
  } catch { /* tenta a da Baileys */ }
  if (ultimaVersao) return ultimaVersao;
  try { return (await fetchLatestBaileysVersion()).version; } catch { return undefined; }
}

// Antes da primeira conexão com a Baileys 7, guarda uma cópia da sessão antiga.
function backupSessaoV6() {
  const destino = `${PASTA_SESSAO_WA}-backup-v6`;
  try {
    if (fs.existsSync(PASTA_SESSAO_WA) && !fs.existsSync(destino)) {
      fs.cpSync(PASTA_SESSAO_WA, destino, { recursive: true });
      log('Cópia de segurança da sessão do WhatsApp criada.');
    }
  } catch (err) { log('Não consegui copiar a sessão do WhatsApp:', err.message); }
}

// ---- Mensagens enviadas (para atender pedidos de reenvio) ----
// Quando o celular de quem recebe não consegue decifrar uma mensagem ("Aguardando mensagem"),
// ele pede ao remetente que mande de novo. Para isso a mensagem precisa estar guardada aqui.
const ARQ_ENVIADAS = path.join(process.env.DADOS_DIR || '/data', 'mensagens-enviadas.json');
const GUARDAR_DIAS = 3;
let enviadas = {};
try { enviadas = JSON.parse(fs.readFileSync(ARQ_ENVIADAS, 'utf8')); } catch { enviadas = {}; }
let gravarPendente = null;

function guardarEnviada(m) {
  if (!m?.key?.id || !m.message) return;
  enviadas[m.key.id] = { t: Date.now(), m: JSON.stringify(m.message, BufferJSON.replacer) };
  const limite = Date.now() - GUARDAR_DIAS * 86400000;
  for (const [id, v] of Object.entries(enviadas)) if (v.t < limite) delete enviadas[id];
  clearTimeout(gravarPendente);
  gravarPendente = setTimeout(() => {
    try { fs.writeFileSync(ARQ_ENVIADAS, JSON.stringify(enviadas)); } catch { /* ignora */ }
  }, 1000);
}

async function obterEnviada(key) {
  const v = enviadas[key?.id];
  if (!v) return undefined;
  try {
    log(`Reenviando mensagem a pedido de um aparelho que não conseguiu abri-la (${key.remoteJid?.split('@')[0] || '?'}).`);
    return proto.Message.fromObject(JSON.parse(v.m, BufferJSON.reviver));
  } catch { return undefined; }
}

// Contador de tentativas de reenvio exigido pela Baileys.
const contadorReenvio = (() => {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => { m.set(k, v); }, del: (k) => { m.delete(k); }, flushAll: () => m.clear() };
})();

// Envia e guarda a mensagem para eventuais pedidos de reenvio.
async function enviarGuardando(s, jid, conteudo) {
  const m = await s.sendMessage(jid, conteudo);
  guardarEnviada(m);
  return m;
}

const status = { conectado: false, qrSvg: null, numero: null, erro: null };
let sock = null;
let geracao = 0; // invalida sockets antigos quando reiniciamos
let aoConectar = () => {};
let aoDesconectar = () => {};
let notaAtual = null; // forma de onda e duração da nota de voz sendo enviada

// O iPhone só toca nota de voz que tenha forma de onda. A Baileys apaga a forma de onda
// quando não consegue gerá-la sozinha, então ela é recolocada aqui, logo antes do envio.
function completarNotaDeVoz(msg) {
  const a = msg?.audioMessage || msg?.ephemeralMessage?.message?.audioMessage;
  if (a && a.ptt && notaAtual) {
    if (!a.waveform?.length && notaAtual.waveform) a.waveform = notaAtual.waveform;
    if (!a.seconds && notaAtual.seconds) a.seconds = notaAtual.seconds;
  }
  return msg;
}

async function iniciar(callbacks = {}) {
  await carregarBaileys();
  backupSessaoV6();
  if (callbacks.aoConectar) aoConectar = callbacks.aoConectar;
  if (callbacks.aoDesconectar) aoDesconectar = callbacks.aoDesconectar;
  const minha = ++geracao;

  const { state, saveCreds } = await useMultiFileAuthState(PASTA_SESSAO_WA);
  const version = await versaoWhatsApp();
  if (version) log(`WhatsApp Web versão ${version.join('.')}.`);
  if (minha !== geracao) return;

  sock = makeWASocket({
    auth: state,
    version,
    logger: loggerBaileys,
    browser: ['Home Assistant', 'Chrome', '120.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    patchMessageBeforeSending: (msg) => completarNotaDeVoz(msg),
    getMessage: obterEnviada,
    msgRetryCounterCache: contadorReenvio,
  });
  const meu = sock;
  meu.ev.on('creds.update', saveCreds);

  meu.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (minha !== geracao) return;
    if (qr) {
      status.qrSvg = await QRCode.toString(qr, { type: 'svg', margin: 1 });
      status.conectado = false;
    }
    if (connection === 'open') {
      Object.assign(status, { conectado: true, qrSvg: null, erro: null, numero: meu.user?.id?.split(':')[0] || null });
      log('WhatsApp conectado.');
      aoConectar();
    }
    if (connection === 'close') {
      status.conectado = false;
      const codigo = lastDisconnect?.error?.output?.statusCode;
      if (codigo === DisconnectReason.loggedOut) {
        log('WhatsApp: aparelho removido no celular. Gerando novo QR Code.');
        status.erro = 'O WhatsApp foi desconectado pelo celular. Leia o QR Code de novo.';
        aoDesconectar(status.erro);
        limparSessao();
        setTimeout(() => iniciar(), 2000);
      } else {
        log(`WhatsApp: conexão caiu (código ${codigo ?? '?'}). Reconectando...`);
        setTimeout(() => { if (minha === geracao) iniciar(); }, 3000);
      }
    }
  });
}

function limparSessao() {
  try { fs.rmSync(PASTA_SESSAO_WA, { recursive: true, force: true }); } catch { /* ignora */ }
}

async function sair() {
  geracao++;
  try { await sock?.logout(); } catch { /* ignora */ }
  try { sock?.end(undefined); } catch { /* ignora */ }
  limparSessao();
  Object.assign(status, { conectado: false, qrSvg: null, numero: null, erro: null });
  setTimeout(() => iniciar(), 1000);
}

async function aguardarConexao(maxSegundos = 120) {
  for (let i = 0; i < maxSegundos && !status.conectado; i++) await esperar(1000);
  if (!status.conectado) throw new Error('WhatsApp não está conectado.');
  return sock;
}

async function listarGrupos() {
  const s = await aguardarConexao(5);
  const grupos = await s.groupFetchAllParticipating();
  return Object.values(grupos)
    .map((g) => ({ nome: g.subject || '(sem nome)', id: g.id }))
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
}

// Descobre o endereço real do número no WhatsApp. Números brasileiros antigos
// às vezes estão registrados SEM o 9 depois do DDD, e o WhatsApp aceita a mensagem
// para o endereço errado sem dar erro (ela só não chega). Por isso perguntamos antes.
const cacheJid = new Map();
async function resolverJid(s, id) {
  if (!id || !id.endsWith('@s.whatsapp.net')) return id; // grupos ficam como estão
  if (cacheJid.has(id)) return cacheJid.get(id);
  const d = id.split('@')[0];
  const candidatos = [d];
  if (d.startsWith('55') && d.length === 13 && d[4] === '9') candidatos.push(d.slice(0, 4) + d.slice(5)); // sem o 9
  if (d.startsWith('55') && d.length === 12) candidatos.push(`${d.slice(0, 4)}9${d.slice(4)}`); // com o 9
  for (const c of candidatos) {
    try {
      const [r] = await s.onWhatsApp(c);
      if (r?.exists && r.jid) {
        cacheJid.set(id, r.jid);
        if (r.jid !== id) log(`  (número ${d} está registrado no WhatsApp como ${r.jid.split('@')[0]})`);
        return r.jid;
      }
    } catch { /* tenta o próximo */ }
  }
  throw new Error(`o número ${d} não foi encontrado no WhatsApp`);
}

// Roda um programa (ffmpeg/ffprobe) sem travar o add-on. Travar por muitos segundos
// faz o WhatsApp achar que a conexão morreu (erro 408).
function rodar(cmd, args, { timeout = 300000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args);
    const partes = [];
    p.stdout.on('data', (c) => partes.push(c));
    p.stderr.on('data', () => {});
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.on('error', () => { clearTimeout(t); resolve({ status: -1, stdout: Buffer.alloc(0) }); });
    p.on('close', (status) => { clearTimeout(t); resolve({ status, stdout: Buffer.concat(partes) }); });
  });
}

// Limite prático do WhatsApp para áudio: ~16 MB. Usamos 15 MB com folga.
const LIMITE_BYTES = 15 * 1024 * 1024;

async function converterOpus(entrada, saida, kbps) {
  const r = await rodar('ffmpeg', ['-y', '-loglevel', 'error', '-i', entrada, '-vn', '-map_metadata', '-1', '-ac', '1', '-ar', '48000',
    '-c:a', 'libopus', '-b:a', `${kbps}k`, '-application', 'voip', '-avoid_negative_ts', 'make_zero', saida]);
  return r.status === 0 && fs.existsSync(saida) ? fs.readFileSync(saida) : null;
}

// Duração em segundos (o iPhone precisa dela na nota de voz).
async function duracaoSegundos(arquivo) {
  const r = await rodar('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', arquivo], { timeout: 60000 });
  const s = Math.ceil(Number(String(r.stdout || '').trim()));
  return Number.isFinite(s) && s > 0 ? s : undefined;
}

// Forma de onda com 64 barras de 0 a 100, igual à que o próprio WhatsApp gera.
async function formaDeOnda(arquivo) {
  const r = await rodar('ffmpeg', ['-v', 'error', '-i', arquivo, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { timeout: 120000 });
  if (r.status !== 0 || !r.stdout?.length) return undefined;
  const amostras = new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2));
  const barras = 64;
  const porBarra = Math.max(1, Math.floor(amostras.length / barras));
  const medias = [];
  for (let b = 0; b < barras; b++) {
    let soma = 0;
    const ini = b * porBarra;
    const fim = Math.min(amostras.length, ini + porBarra);
    for (let i = ini; i < fim; i++) soma += Math.abs(amostras[i]);
    medias.push(fim > ini ? soma / (fim - ini) : 0);
  }
  const max = Math.max(...medias) || 1;
  return new Uint8Array(medias.map((m) => Math.round((m / max) * 100)));
}

async function extrasNotaDeVoz(buffer) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'nota-'));
  const arq = path.join(pasta, 'nota.ogg');
  try {
    fs.writeFileSync(arq, buffer);
    return { seconds: await duracaoSegundos(arq), waveform: await formaDeOnda(arq) };
  } catch {
    return {};
  } finally {
    try { fs.rmSync(pasta, { recursive: true, force: true }); } catch { /* ignora */ }
  }
}

// Converte qualquer áudio (m4a, mp3...) para nota de voz do WhatsApp (ogg/opus).
// Se o resultado passar do limite de tamanho do WhatsApp, reduz a qualidade e tenta de novo.
// Se a conversão falhar, envia o arquivo original como áudio comum.
async function prepararNotaDeVoz(audio) {
  if (audio.mime.includes('ogg') && audio.buffer.length <= LIMITE_BYTES) {
    return { buffer: audio.buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, reduzido: false };
  }
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'oracao-'));
  const entrada = path.join(pasta, `entrada${audio.ext || '.m4a'}`);
  const saida = path.join(pasta, 'saida.ogg');
  try {
    fs.writeFileSync(entrada, audio.buffer);
    let kbps = 48;
    let buffer = await converterOpus(entrada, saida, kbps);
    let reduzido = false;
    for (let tentativa = 0; buffer && buffer.length > LIMITE_BYTES && tentativa < 3; tentativa++) {
      // Calcula uma qualidade menor proporcional ao excesso (mínimo 12 kbps, ainda claro para voz).
      kbps = Math.max(12, Math.floor((kbps * LIMITE_BYTES * 0.9) / buffer.length));
      log(`Áudio grande demais para o WhatsApp (${(buffer.length / 1048576).toFixed(1)} MB). Reduzindo a qualidade para ${kbps} kbps...`);
      buffer = await converterOpus(entrada, saida, kbps);
      reduzido = true;
    }
    if (buffer) {
      log(`Convertido para nota de voz: ${(buffer.length / 1024).toFixed(0)} KB (${kbps} kbps).`);
      if (buffer.length > LIMITE_BYTES) throw new Error('mesmo com a qualidade mínima, o áudio passou do limite de tamanho do WhatsApp');
      return { buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, reduzido, kbps };
    }
    log('Não consegui converter para nota de voz; enviando como áudio comum.');
  } finally {
    try { fs.rmSync(pasta, { recursive: true, force: true }); } catch { /* ignora */ }
  }
  if (audio.buffer.length > LIMITE_BYTES) throw new Error('o áudio passou do limite de tamanho do WhatsApp e não pôde ser convertido');
  const mimetype = /m4a|mp4|aac/.test(audio.mime) ? 'audio/mp4' : audio.mime;
  return { buffer: audio.buffer, mimetype, ptt: false, reduzido: false };
}

// ---- Envio do áudio ----
// O áudio é enviado UMA vez aos servidores de mídia do WhatsApp e a mesma mídia é reaproveitada
// para todos os destinos. Antes, cada destino fazia o seu próprio envio de ~4 MB, e bastava uma
// instabilidade para um grupo ficar só com a mensagem de texto, sem o áudio.
const ESPERAS_UPLOAD_S = [30, 120, 300]; // pausas entre as tentativas de subir o áudio
const TEMPO_LIMITE_UPLOAD_MS = 3 * 60 * 1000;
const MIDIA_VALIDA_MS = 6 * 60 * 60 * 1000; // reaproveita a mídia já enviada por até 6 horas
let midiaPronta = null; // { origem, nota, conteudo, quando }

async function subirAudio(audio) {
  if (midiaPronta && midiaPronta.origem === audio.buffer && Date.now() - midiaPronta.quando < MIDIA_VALIDA_MS) {
    return midiaPronta;
  }
  const nota = await prepararNotaDeVoz(audio);
  notaAtual = nota.ptt ? await extrasNotaDeVoz(nota.buffer) : null;
  if (notaAtual) log(`Nota de voz: ${notaAtual.seconds ?? '?'} s, forma de onda ${notaAtual.waveform ? 'ok' : 'indisponível'}.`);

  let erro = null;
  for (let tentativa = 1; tentativa <= ESPERAS_UPLOAD_S.length + 1; tentativa++) {
    try {
      const s = await aguardarConexao();
      // Depois de uma queda de conexão a autorização de mídia antiga pode não valer mais.
      if (tentativa > 1) await s.refreshMediaConn(true).catch(() => {});
      const conteudo = await prepareWAMessageMedia({
        audio: nota.buffer,
        mimetype: nota.mimetype,
        ptt: nota.ptt,
        ...(notaAtual?.seconds ? { seconds: notaAtual.seconds } : {}),
        ...(notaAtual?.waveform ? { waveform: notaAtual.waveform } : {}),
      }, { upload: s.waUploadToServer, mediaUploadTimeoutMs: TEMPO_LIMITE_UPLOAD_MS, logger: loggerBaileys });
      log(`Áudio enviado ao WhatsApp${tentativa > 1 ? ` (na ${tentativa}ª tentativa)` : ''}; será reaproveitado para todos os destinos.`);
      midiaPronta = { origem: audio.buffer, nota, conteudo, quando: Date.now() };
      return midiaPronta;
    } catch (err) {
      erro = err;
      const espera = ESPERAS_UPLOAD_S[tentativa - 1];
      if (espera) {
        log(`Não consegui enviar o áudio ao WhatsApp (${err.message}). Nova tentativa em ${espera >= 60 ? `${espera / 60} min` : `${espera} s`}...`);
        await esperar(espera * 1000);
      }
    }
  }
  throw new Error(`não consegui enviar o áudio ao WhatsApp após ${ESPERAS_UPLOAD_S.length + 1} tentativas (${erro?.message})`);
}

// Manda para um destino a mídia que já está nos servidores do WhatsApp (envio leve, sem upload).
async function enviarMidiaPronta(s, jid, midia) {
  const conteudo = proto.Message.fromObject(proto.Message.toObject(midia.conteudo));
  const m = generateWAMessageFromContent(jid, conteudo, { userJid: s.user?.id });
  await s.relayMessage(jid, m.message, { messageId: m.key.id });
  guardarEnviada(m);
  return m;
}

// Envia para cada destino, um por vez, com pausa aleatória entre eles:
// primeiro a mensagem do dia (se houver), depois o áudio, depois a legenda (se houver).
// O áudio sobe ao WhatsApp ANTES de qualquer texto: se não subir, nenhum grupo recebe só a mensagem.
// semTexto: ids que já receberam a mensagem do dia numa rodada anterior (não repete o texto).
async function enviarAudio(audio, destinos, { intervalo = { min: 20, max: 60 }, mensagem = '', legenda = '', semTexto = [] } = {}) {
  const resultado = { ok: [], falhas: [], erros: {}, textoSemAudio: [], reduzido: null };
  let midia;
  try {
    midia = await subirAudio(audio);
  } catch (err) {
    log(`  ✘ ${err.message}. Nada foi enviado aos destinos.`);
    for (const d of destinos) {
      resultado.falhas.push(d.nome);
      resultado.erros[d.nome] = err.message;
    }
    return resultado;
  }
  resultado.reduzido = midia.nota.reduzido ? midia.nota.kbps : null;
  const jaTemTexto = new Set(semTexto);

  for (let i = 0; i < destinos.length; i++) {
    const d = destinos[i];
    let erro = null;
    let textoOk = jaTemTexto.has(d.id);
    let audioOk = false;
    const esperas = [10, 45]; // pausas (s) antes da 2ª e 3ª tentativas
    for (let tentativa = 1; tentativa <= esperas.length + 1; tentativa++) {
      try {
        const s = await aguardarConexao();
        const jid = await resolverJid(s, d.id);
        if (mensagem && !textoOk) {
          await s.sendPresenceUpdate('composing', jid).catch(() => {});
          await esperar(aleatorio(1500, 3500));
          await enviarGuardando(s, jid, { text: mensagem });
          textoOk = true;
          await esperar(aleatorio(1000, 2500));
        }
        if (!audioOk) {
          await s.sendPresenceUpdate('recording', jid).catch(() => {});
          await esperar(aleatorio(2000, 5000));
          await enviarMidiaPronta(s, jid, midia);
          audioOk = true;
          await s.sendPresenceUpdate('paused', jid).catch(() => {});
        }
        if (legenda) await enviarGuardando(s, jid, { text: legenda });
        log(`  ✔ ${d.nome}${tentativa > 1 ? ` (na ${tentativa}ª tentativa)` : ''}`);
        resultado.ok.push(d.nome);
        erro = null;
        break;
      } catch (err) {
        erro = err;
        const espera = esperas[tentativa - 1];
        if (espera) {
          log(`  … ${d.nome}: ${err.message}. Tentando de novo em ${espera} s...`);
          await esperar(espera * 1000);
        }
      }
    }
    if (erro) {
      log(`  ✘ ${d.nome}: ${erro.message}`);
      resultado.falhas.push(d.nome);
      resultado.erros[d.nome] = erro.message;
      if (mensagem && textoOk && !audioOk) resultado.textoSemAudio.push(d.id);
    }
    if (i < destinos.length - 1) await esperar(aleatorio(intervalo.min, intervalo.max) * 1000);
  }
  return resultado;
}

// Mensagem de texto simples (usada para avisar você quando o áudio não chegou).
async function enviarTexto(id, texto) {
  const s = await aguardarConexao(30);
  const jid = await resolverJid(s, id);
  await enviarGuardando(s, jid, { text: texto });
}

function encerrar() {
  geracao++;
  try { sock?.end(undefined); } catch { /* ignora */ }
}

module.exports = { status, iniciar, sair, listarGrupos, enviarAudio, enviarTexto, encerrar };
