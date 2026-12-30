import 'server-only';

/**
 * Envío SMTP directo (Gmail, puerto 465 con TLS) usando los sockets de Cloudflare Workers.
 * Reemplaza a nodemailer cuando el sitio corre en Cloudflare, donde nodemailer no logra conectarse.
 */
type Msg = { host: string; port: number; user: string; pass: string; from: string; to: string; subject: string; html: string; text: string; replyTo?: string };

const enc = new TextEncoder();
const b64 = (s: string) => {
  const bytes = enc.encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};
const wrap76 = (s: string) => s.replace(/.{1,76}/g, (m) => m + '\r\n');
const encWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const addr = (s: string) => (s.match(/<([^>]+)>/)?.[1] ?? s).trim();
function encFrom(from: string) {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m && m[1] ? `${encWord(m[1])} <${m[2]}>` : from;
}

export async function smtpSendWorker(m: Msg): Promise<{ response: string; messageId: string }> {
  // @ts-ignore módulo propio del entorno de Cloudflare Workers
  const { connect } = await import(/* webpackIgnore: true */ 'cloudflare:sockets');
  const socket = connect({ hostname: m.host, port: m.port }, { secureTransport: m.port === 465 ? 'on' : 'off', allowHalfOpen: false });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error('tiempo de espera agotado')), ms));

  async function reply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const nl = buf.indexOf('\r\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        lines.push(line);
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) return { code: Number(line.slice(0, 3)), text: lines.join('\n') };
        continue;
      }
      const { value, done } = await Promise.race([reader.read(), deadline(10000)]);
      if (done) throw new Error('el servidor cerró la conexión');
      buf += dec.decode(value, { stream: true });
    }
  }
  async function cmd(line: string, expect: number[]) {
    await writer.write(enc.encode(line + '\r\n'));
    const r = await reply();
    if (!expect.includes(r.code)) throw new Error(`${line.split(' ')[0]} → ${r.text}`);
    return r;
  }

  const domain = addr(m.from).split('@')[1] || 'localhost';
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  try {
    const hello = await reply();
    if (hello.code !== 220) throw new Error(`saludo → ${hello.text}`);
    await cmd(`EHLO ${domain}`, [250]);
    await cmd(`AUTH PLAIN ${b64(`\u0000${m.user}\u0000${m.pass}`)}`, [235]);
    await cmd(`MAIL FROM:<${addr(m.from)}>`, [250]);
    await cmd(`RCPT TO:<${addr(m.to)}>`, [250, 251]);
    await cmd('DATA', [354]);
    const boundary = 'b' + crypto.randomUUID().replace(/-/g, '');
    const headers = [
      `From: ${encFrom(m.from)}`,
      `To: ${m.to}`,
      m.replyTo ? `Reply-To: ${m.replyTo}` : '',
      `Subject: ${encWord(m.subject)}`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ].filter(Boolean);
    const body =
      headers.join('\r\n') + '\r\n\r\n' +
      `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(m.text))}` +
      `--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(m.html))}` +
      `--${boundary}--\r\n`;
    const r = await cmd(body + '.', [250]);
    await writer.write(enc.encode('QUIT\r\n')).catch(() => {});
    return { response: r.text, messageId };
  } finally {
    try { await socket.close(); } catch {}
  }
}
