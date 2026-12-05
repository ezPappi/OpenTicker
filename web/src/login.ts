// First-run setup (creates the admin) and the login screen.

import { api, errorText } from './api';
import type { Me } from './session';
import { h } from './ui';

export function showAuthScreen(setup: boolean): Promise<Me> {
    return new Promise((resolve) => {
        const user = h('input', { class: 'pc-input', name: 'username', autocomplete: 'username', spellcheck: 'false', required: true });
        const pass = h('input', {
            class: 'pc-input',
            type: 'password',
            name: 'password',
            autocomplete: setup ? 'new-password' : 'current-password',
            required: true,
        });
        const pass2 = h('input', { class: 'pc-input', type: 'password', autocomplete: 'new-password' });
        const err = h('div', { class: 'pc-modal-error', hidden: true });
        const btn = h('button', { class: 'pc-btn pc-btn-primary pc-auth-submit', type: 'submit' }, setup ? 'Create admin account' : 'Log in');
        const form = h(
            'form',
            { class: 'pc-auth' },
            h('div', { class: 'pc-auth-logo' }, h('img', { src: '/favicon.svg', alt: '' }), 'OpenTicker'),
            setup
                ? h('p', { class: 'pc-auth-text' }, 'Welcome! Create the first account. It becomes the administrator, who can add the other users.')
                : null,
            err,
            h('label', { class: 'pc-field' }, h('span', { class: 'pc-field-label' }, 'Username'), user),
            h('label', { class: 'pc-field' }, h('span', { class: 'pc-field-label' }, 'Password'), pass),
            setup ? h('label', { class: 'pc-field' }, h('span', { class: 'pc-field-label' }, 'Repeat password'), pass2) : null,
            btn,
        );
        const screen = h('div', { class: 'pc-auth-screen' }, form);
        document.body.appendChild(screen);
        user.focus();

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            err.hidden = true;
            if (setup && pass.value !== pass2.value) {
                err.textContent = 'The passwords don’t match';
                err.hidden = false;
                return;
            }
            btn.disabled = true;
            try {
                const { user: me } = setup ? await api.setup(user.value.trim(), pass.value) : await api.login(user.value.trim(), pass.value);
                screen.remove();
                resolve(me);
            } catch (ex) {
                err.textContent = errorText(ex);
                err.hidden = false;
                pass.select();
            } finally {
                btn.disabled = false;
            }
        });
    });
}
