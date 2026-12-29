// Account settings (email, password), user administration for admins, and log out.

import { displayInfo } from '../ipad';
import { registerIcon, registerWidgetAction } from '@luxalgo/vela/plugin';
import { api, errorText } from '../api';
import { getMe, setMe, type Me } from '../session';
import { AskBar, field, h, ICON_SVG, Modal, isTouch } from '../ui';

registerIcon('pc-user', ICON_SVG.user);

export function openAccount(): void {
    const me = getMe();
    const m = new Modal(`Account — ${me.username}`, { width: 620 });
    const ask = new AskBar();
    m.body.append(ask.el);

    // ---- profile
    const email = h('input', { class: 'pc-input', type: 'email', value: me.email, placeholder: 'you@example.com' });
    const saveEmail = h('button', { class: 'pc-btn' }, 'Save');
    const testEmail = h('button', { class: 'pc-btn' }, 'Send test email');
    const profileMsg = h('span', { class: 'pc-field-hint' });
    saveEmail.addEventListener('click', async () => {
        try {
            setMe(await api.updateMe({ email: email.value }));
            profileMsg.textContent = 'Saved.';
            m.showError(null);
        } catch (e) {
            m.showError(errorText(e));
        }
    });
    testEmail.addEventListener('click', async () => {
        profileMsg.textContent = 'Sending…';
        try {
            await api.testNotification('email');
            profileMsg.textContent = `Sent to ${getMe().email}.`;
        } catch (e) {
            profileMsg.textContent = '';
            m.showError(errorText(e));
        }
    });
    m.body.append(
        h('h3', { class: 'pc-section' }, 'Notifications'),
        field('Email for alerts', h('div', { class: 'pc-row' }, email, saveEmail, testEmail)),
        profileMsg,
    );

    // ---- password
    const cur = h('input', { class: 'pc-input', type: 'password', autocomplete: 'current-password' });
    const n1 = h('input', { class: 'pc-input', type: 'password', autocomplete: 'new-password' });
    const n2 = h('input', { class: 'pc-input', type: 'password', autocomplete: 'new-password' });
    const pwMsg = h('span', { class: 'pc-field-hint' });
    const pwBtn = h('button', { class: 'pc-btn' }, 'Change password');
    pwBtn.addEventListener('click', async () => {
        if (n1.value !== n2.value) return m.showError('The new passwords don’t match');
        try {
            await api.updateMe({ currentPassword: cur.value, newPassword: n1.value });
            cur.value = n1.value = n2.value = '';
            pwMsg.textContent = 'Password changed. Other sessions were logged out.';
            m.showError(null);
        } catch (e) {
            m.showError(errorText(e));
        }
    });
    m.body.append(
        h('h3', { class: 'pc-section' }, 'Password'),
        h('div', { class: 'pc-grid3' }, field('Current', cur), field('New', n1), field('Repeat new', n2)),
        h('div', { class: 'pc-row' }, pwBtn, pwMsg),
    );

    // ---- apps connected through the MCP connector (Claude)
    const conns = h('div', { class: 'pc-conns' });
    const mcpUrl = `${window.location.origin}/mcp`;
    const copyUrl = h('button', { class: 'pc-btn' }, 'Copy');
    copyUrl.addEventListener('click', () => {
        void navigator.clipboard?.writeText(mcpUrl).then(() => (copyUrl.textContent = 'Copied'));
    });
    const renderConns = async () => {
        let list: Awaited<ReturnType<typeof api.connections>> = [];
        try {
            list = await api.connections();
        } catch {
            conns.replaceChildren(h('span', { class: 'pc-field-hint' }, 'Could not load connected apps.'));
            return;
        }
        if (!list.length) {
            conns.replaceChildren(h('span', { class: 'pc-field-hint' }, 'No apps connected.'));
            return;
        }
        const when = (t: number | null) => (t ? new Date(t * 1000).toLocaleString() : '—');
        conns.replaceChildren(
            ...list.map((c) =>
                h(
                    'div',
                    { class: 'pc-conn' },
                    h(
                        'span',
                        {},
                        h('b', {}, c.client),
                        h('span', { class: 'pc-field-hint' }, ` ${c.host} · ${c.scopes.includes('write') ? 'read and change' : 'read only'}`),
                        h('br'),
                        h('span', { class: 'pc-field-hint' }, `Connected ${when(c.created)} · last used ${when(c.lastUsed)}`),
                    ),
                    h(
                        'button',
                        {
                            class: 'pc-btn',
                            onclick: async () => {
                                if (!(await ask.confirm(`Disconnect ${c.client}? It loses access at once.`, 'Disconnect'))) return;
                                try {
                                    await api.disconnect(c.id);
                                } catch (e) {
                                    m.showError(errorText(e));
                                }
                                void renderConns();
                            },
                        },
                        'Disconnect',
                    ),
                ),
            ),
        );
    };
    m.body.append(
        h('h3', { class: 'pc-section' }, 'Connected apps'),
        h(
            'p',
            { class: 'pc-field-hint' },
            'Let Claude read prices and your watchlists, alerts and scripts, and change them if you allow it. In Claude: Settings → Connectors → Add custom connector, with this address:',
        ),
        h('div', { class: 'pc-row' }, h('input', { class: 'pc-input', readonly: true, value: mcpUrl, onfocus: (e: Event) => (e.target as HTMLInputElement).select() }), copyUrl),
        conns,
    );
    void renderConns();

    // ---- users (admins)
    if (me.isAdmin) {
        const table = h('div', { class: 'pc-users' });
        const render = async () => {
            let users: Me[] = [];
            try {
                users = await api.users();
            } catch (e) {
                m.showError(errorText(e));
                return;
            }
            table.replaceChildren(
                h('div', { class: 'pc-users-row pc-users-head' }, h('span', {}, 'User'), h('span', {}, 'Admin'), h('span', {}, 'Disabled'), h('span', {})),
                ...users.map((u) => {
                    const admin = h('input', { type: 'checkbox', checked: u.isAdmin, disabled: u.id === me.id });
                    const disabled = h('input', { type: 'checkbox', checked: u.disabled, disabled: u.id === me.id });
                    const patch = async (p: Parameters<typeof api.updateUser>[1]) => {
                        try {
                            await api.updateUser(u.id, p);
                            m.showError(null);
                        } catch (e) {
                            m.showError(errorText(e));
                        }
                        void render();
                    };
                    admin.addEventListener('change', () => void patch({ isAdmin: admin.checked }));
                    disabled.addEventListener('change', () => void patch({ disabled: disabled.checked }));
                    return h(
                        'div',
                        { class: 'pc-users-row' },
                        h('span', {}, h('b', {}, u.username), u.email ? h('span', { class: 'pc-field-hint' }, ` ${u.email}`) : null),
                        admin,
                        disabled,
                        h(
                            'span',
                            { class: 'pc-row' },
                            h(
                                'button',
                                {
                                    class: 'pc-btn',
                                    onclick: async () => {
                                        const pw = await ask.prompt(`New password for ${u.username}`, '', 'Set password');
                                        if (pw) await patch({ password: pw });
                                    },
                                },
                                'Reset password',
                            ),
                            u.id === me.id
                                ? null
                                : h(
                                      'button',
                                      {
                                          class: 'pc-btn',
                                          onclick: async () => {
                                              if (!(await ask.confirm(`Delete ${u.username} and all their scripts, layouts and alerts?`, 'Delete'))) return;
                                              try {
                                                  await api.deleteUser(u.id);
                                              } catch (e) {
                                                  m.showError(errorText(e));
                                              }
                                              void render();
                                          },
                                      },
                                      'Delete',
                                  ),
                        ),
                    );
                }),
            );
        };
        const nu = h('input', { class: 'pc-input', placeholder: 'username', spellcheck: 'false' });
        const np = h('input', { class: 'pc-input', type: 'password', placeholder: 'password (8+ characters)', autocomplete: 'new-password' });
        const na = h('input', { type: 'checkbox' });
        const add = h('button', { class: 'pc-btn pc-btn-primary' }, 'Add user');
        add.addEventListener('click', async () => {
            try {
                await api.createUser({ username: nu.value.trim(), password: np.value, isAdmin: na.checked });
                nu.value = np.value = '';
                na.checked = false;
                m.showError(null);
                void render();
            } catch (e) {
                m.showError(errorText(e));
            }
        });
        m.body.append(
            h('h3', { class: 'pc-section' }, 'Users'),
            table,
            h('div', { class: 'pc-row pc-adduser' }, nu, np, h('label', { class: 'pc-check' }, na, ' Admin'), add),
        );
        void render();
    }

    // The credits line under the app is hidden on phones; show it here instead.
    const credits = document.querySelector('.pc-attribution');
    if (credits) {
        const about = h('div', { class: 'pc-about' });
        about.innerHTML = credits.innerHTML;
        m.body.append(h('h3', { class: 'pc-section' }, 'About'), about);
        if (isTouch()) m.body.append(h('div', { class: 'pc-about pc-about-display' }, displayInfo()));
    }

    m.footer.append(
        h(
            'button',
            {
                class: 'pc-btn',
                onclick: async () => {
                    await api.logout().catch(() => undefined);
                    window.location.reload();
                },
            },
            'Log out',
        ),
        h('span', { class: 'pc-spacer' }),
        h('button', { class: 'pc-btn pc-btn-primary', onclick: () => m.close() }, 'Done'),
    );
}

registerWidgetAction({
    id: 'openticker.account',
    target: 'sidebar',
    label: 'Account',
    icon: 'pc-user',
    order: 100,
    run: () => openAccount(),
});
