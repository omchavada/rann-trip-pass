const btn = document.getElementById('refreshCaptcha');
const img = document.getElementById('captchaImg');
const cid = document.getElementById('captchaId');
const codeInput = document.querySelector('input[name="captcha"]');

async function refreshCaptcha() {
  if (!btn || !img || !cid) return;
  btn.disabled = true;
  try {
    const res = await fetch('/api/captcha', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    cid.value = data.id;
    img.src = data.url;
    if (codeInput) codeInput.value = '';
  } finally {
    btn.disabled = false;
  }
}

if (btn) btn.addEventListener('click', refreshCaptcha);
if (img) img.addEventListener('click', refreshCaptcha);
