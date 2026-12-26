// API access request: builds an email to the operator in the visitor's own email app.
// Nothing is sent to or stored by this server.
(() => {
  const $ = (id) => document.getElementById(id);
  const contact = $('access').dataset.contact;
  const val = (id) => $(id).value.trim();

  function check() {
    if (!val('name')) return 'Please enter your name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val('email'))) return 'Please enter a valid email address.';
    const v = val('volume');
    if (v && !(Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 10000000)) return 'Expected links per month must be a whole number from 1 to 10,000,000.';
    if (!val('purpose')) return 'Please say briefly what you will use the key for.';
    if (!$('terms').checked) return 'Please confirm you have read the Terms of Use.';
    return '';
  }

  $('request').addEventListener('submit', (e) => {
    e.preventDefault();
    $('prepare').click();
  });
  $('prepare').addEventListener('click', () => {
    const problem = check();
    $('form-error').textContent = problem;
    $('form-error').hidden = !problem;
    if (problem) return;
    const uses = [...document.querySelectorAll('input[name="use"]:checked')].map((c) => c.value);
    const lines = [
      'Hello,',
      '',
      'I would like an API key for Flicker.',
      '',
      `Name: ${val('name')}`,
      `Email: ${val('email')}`,
      `Organisation: ${val('org') || '-'}`,
      `Plan: ${$('plan').value}`,
      `Term: ${$('term').value}`,
      `Expected links per month: ${val('volume') || '-'}`,
      `How I will use it: ${uses.join(', ') || '-'}`,
      `What for: ${val('purpose')}`,
      '',
      'I have read the Terms of Use.',
    ];
    const text = lines.join('\n');
    const subject = `API key request: ${$('plan').value}`;
    const href = `mailto:${encodeURIComponent(contact)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
    $('to').textContent = contact;
    $('mail-text').value = `To: ${contact}\nSubject: ${subject}\n\n${text}`;
    $('mailto').href = href;
    $('ready').hidden = false;
    $('ready').scrollIntoView({ behavior: 'smooth', block: 'start' });
    window.location.href = href;
  });

  $('copy-mail').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('mail-text').value);
      $('copy-mail').textContent = 'Copied';
    } catch {
      $('mail-text').select();
    }
  });
})();
