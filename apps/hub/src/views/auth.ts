/** Sign-in, onboarding and error pages. */
import { html, type Raw } from './html.js';
import { csrfField } from './parts.js';
import { otherSignInMethods, type Methods } from './account.js';


/** csrf: when the browser already holds a session (signing in again, or as someone else), every form carries it. */
export function loginPage(opts: { sent?: boolean; error?: string; notice?: string; next?: string | null; methods?: Methods; csrf?: string }): Raw {
  return html`<section class="narrow">
  <h1>Sign in</h1>
  ${opts.sent ? html`<p class="flash">If that address can sign in, a link is on its way. It works once, for 15 minutes.</p>` : html`
  <p class="muted">We email you a sign-in link. No password.</p>
  ${opts.error ? html`<p class="error">${opts.error}</p>` : ''}
  ${opts.notice ? html`<p class="flash">${opts.notice}</p>` : ''}
  <form method="post" action="/login" class="stack">${opts.csrf ? csrfField(opts.csrf) : ''}
    ${opts.next ? html`<input type="hidden" name="next" value="${opts.next}">` : ''}
    <label for="email">Work email</label>
    <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
    <button>Email me a link</button>
  </form>
  ${otherSignInMethods(opts.methods ?? { google: false, microsoft: false, sso: false }, opts.next ?? null, opts.csrf)}`}
</section>`;
}

/** The page a sign-in link opens: one button, so a link opened by a mail scanner signs nobody in. */
/** csrf: a confirmation link is opened in the browser that holds the session it confirms, so its form needs the token. */
export function confirmSignInPage(token: string, next: string | null, csrf?: string): Raw {
  return html`<section class="narrow">
  <h1>Sign in</h1>
  <form method="post" action="/auth/verify" class="stack">${csrf ? csrfField(csrf) : ''}
    <input type="hidden" name="token" value="${token}">
    ${next ? html`<input type="hidden" name="next" value="${next}">` : ''}
    <button>Sign in to Billconcile</button>
  </form>
  <p class="muted">The link works once, for 15 minutes.</p>
</section>`;
}

export function onboardingPage(csrf: string, error?: string): Raw {
  return html`<section class="narrow">
  <h1>Set up your organization</h1>
  <p class="muted">Reports from <code>billconcile assure --upload</code> land in a project. You can add more later.</p>
  ${error ? html`<p class="error">${error}</p>` : ''}
  <form method="post" action="/onboarding" class="stack">${csrfField(csrf)}
    <label for="org">Organization</label><input id="org" name="org" required maxlength="120">
    <label for="project">First project</label><input id="project" name="project" required maxlength="80" value="Production billing">
    <button>Create</button>
  </form>
</section>`;
}

export function errorPage(status: number, message: string): Raw {
  return html`<section class="narrow"><h1>${status === 404 ? 'Not found' : status === 403 ? 'Not allowed' : 'Something went wrong'}</h1><p>${message}</p><p><a href="/">Home</a></p></section>`;
}
