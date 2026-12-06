// Shared behavior for every page: waitlist forms, copy buttons, and the docs table of contents.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Waitlist forms post JSON to their data-endpoint (a newsletter or form service).
 * With no endpoint configured the site says so plainly instead of pretending to sign anyone up.
 */
function initSignupForms(): void {
  document.querySelectorAll<HTMLFormElement>('form.signup').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = form.querySelector<HTMLInputElement>('input[type="email"]')!;
      const status = form.querySelector<HTMLElement>('.status')!;
      const email = input.value.trim();
      const interest = form.querySelector<HTMLSelectElement>('select[name="interest"]')?.value;
      status.className = 'status';
      if (!EMAIL.test(email)) {
        status.textContent = 'Enter an email address like you@company.com.';
        status.classList.add('warn');
        input.focus();
        return;
      }
      const endpoint = form.dataset.endpoint || import.meta.env.VITE_SIGNUP_ENDPOINT || '';
      if (!endpoint) {
        status.textContent = 'Sign-ups are not connected yet, so nothing was saved.';
        status.classList.add('warn');
        return;
      }
      status.textContent = 'Joining…';
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, source: form.id || location.pathname, ...(interest ? { interest } : {}) }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        status.textContent = form.dataset.done || "You're on the list. One email when it ships.";
        status.classList.add('ok');
        form.reset();
      } catch {
        status.textContent = 'That did not go through. Try again in a minute.';
        status.classList.add('warn');
      }
    });
  });
}

/** Buttons with data-copy="<element id>" copy that element's text. */
function initCopyButtons(): void {
  document.querySelectorAll<HTMLButtonElement>('button[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.copy!);
      if (!target) return;
      const label = btn.textContent;
      const select = () => {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        btn.textContent = 'Selected';
      };
      try {
        navigator.clipboard.writeText(target.textContent ?? '').then(() => {
          btn.textContent = 'Copied';
          setTimeout(() => (btn.textContent = label), 1500);
        }, select);
      } catch {
        select();
      }
    });
  });
}

/** Highlight the docs section currently in view. */
function initDocsNav(): void {
  const links = [...document.querySelectorAll<HTMLAnchorElement>('.docs-nav a[href^="#"]')];
  if (!links.length || !('IntersectionObserver' in window)) return;
  const byId = new Map(links.map((a) => [a.getAttribute('href')!.slice(1), a]));
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        links.forEach((a) => a.classList.remove('active'));
        byId.get(entry.target.id)?.classList.add('active');
      }
    },
    { rootMargin: '-80px 0px -70% 0px' },
  );
  byId.forEach((_a, id) => {
    const el = document.getElementById(id);
    if (el) observer.observe(el);
  });
}

initSignupForms();
initCopyButtons();
initDocsNav();
