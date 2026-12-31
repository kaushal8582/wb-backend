import cron from 'node-cron';

const DEFAULT_BACKEND_URL = 'https://wb-backend-au0f.onrender.com';
const PING_TIMEOUT_MS = 15000;

export async function pingBackend() {
  const baseUrl = (
    process.env.Backend_URL ||
    process.env.BACKEND_URL ||
    DEFAULT_BACKEND_URL
  )
    .trim()
    .replace(/\/$/, '');

  const url = `${baseUrl}/api/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
    });
    console.log(`[KeepAlive] GET ${url} -> ${res.status}`);
  } catch (err) {
    console.error(`[KeepAlive] Ping failed for ${url}:`, err.message);
  } finally {
    clearTimeout(timer);
  }
}

export function startKeepAliveCron() {
  const task = cron.schedule('*/5 * * * *', () => {
    pingBackend();
  });

  console.log('[KeepAlive] Scheduled self-ping every 5 minutes');
  return task;
}
