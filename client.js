/**
 * Client half of Permanent session delete.
 *
 * Registers one native structured action on the shared Session context menu
 * through ctx.contextMenus. No DOM scraping, prototype patching, remote
 * scripts, or timers: the confirmation dialog and its styles live inside this
 * plugin's own shell.overlay registration.
 */
window.__ModuleLoader__.load({
  id: '@local/session-hard-delete',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const API = '/api/session-hard-delete';
    const NS = 'sessionHardDelete';
    const ICON_KEY = 'sessionHardDelete.trash';
    const MESSAGES = {
      en: {
        menuAction: 'Delete permanently…',
        menuRunning: 'Delete permanently… (finish or stop this session first)',
        menuUnavailable: 'Delete permanently… (restart DSH first)',
        deleteTitle: 'Delete session permanently?',
        deleteBody: 'This will permanently delete “{title}” from this computer. This cannot be undone.',
        subsOne: 'This session also created {count} sub-session. It will be deleted too.',
        subsMany: 'This session also created {count} sub-sessions. They will all be deleted too.',
        explanation: 'Archiving only hides a session and lets you restore it. Deleting removes its stored conversation history, saved title, and workspace link. Files the session created in your folders are not touched.',
        untitled: 'Untitled session',
        close: 'Close',
        cancel: 'Cancel',
        confirm: 'Delete permanently',
        deleting: 'Deleting this session and its data…',
        deleted: 'Deleted “{title}” permanently.',
        deletedWithSubs: 'Deleted “{title}” and {count} sub-session(s) permanently.',
        deletedNeedsRefresh: 'Deleted “{title}”. If it still appears in the list, reopen DSH to refresh.',
        cleanupIncomplete: 'DSH removed the session from its lists, but the operating system could not erase {count} staged folder(s). Quit DSH, then delete this folder manually: {path}',
        errorOpen: 'This session is still open in DSH. Close it or switch away and try again.',
        errorRunning: 'This session is still running. Wait for it to finish, then try again.',
        errorNotFound: 'That session no longer exists.',
        errorNetwork: 'Could not reach DSH to confirm the deletion. The session may not have been deleted.',
        errorUnknown: 'The session could not be deleted.',
      },
      zh: {
        menuAction: '永久删除…',
        menuRunning: '永久删除…（请先结束或停止此会话）',
        menuUnavailable: '永久删除…（请先重启 DSH）',
        deleteTitle: '永久删除会话？',
        deleteBody: '这将从本机永久删除“{title}”。此操作无法撤销。',
        subsOne: '此会话还创建了 {count} 个子会话，它也会被一并删除。',
        subsMany: '此会话还创建了 {count} 个子会话，它们也会被一并删除。',
        explanation: '归档只会隐藏会话并允许恢复。删除会移除已存储的对话历史、保存的标题和工作区关联。会话在你的文件夹中创建的文件不会受影响。',
        untitled: '未命名会话',
        close: '关闭',
        cancel: '取消',
        confirm: '永久删除',
        deleting: '正在删除此会话及其数据…',
        deleted: '已永久删除“{title}”。',
        deletedWithSubs: '已永久删除“{title}”以及 {count} 个子会话。',
        deletedNeedsRefresh: '已删除“{title}”。如果它仍显示在列表中，请重新打开 DSH 以刷新。',
        cleanupIncomplete: 'DSH 已将该会话从列表中移除，但操作系统无法清除 {count} 个暂存文件夹。请退出 DSH 后手动删除此文件夹：{path}',
        errorOpen: '此会话仍在 DSH 中打开。请关闭它或切换到其他会话后重试。',
        errorRunning: '此会话仍在运行。请等待其结束后重试。',
        errorNotFound: '该会话已不存在。',
        errorNetwork: '无法连接 DSH 确认删除。该会话可能尚未被删除。',
        errorUnknown: '无法删除该会话。',
      },
    };

    const STYLES = `
.dsh-sdh-root {
  position: fixed; inset: 0; z-index: 1200; box-sizing: border-box;
  display: flex; align-items: center; justify-content: center; padding: 24px;
  font-family: inherit; -webkit-font-smoothing: antialiased;
}
.dsh-sdh-mask {
  position: absolute; inset: 0;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 68%, transparent);
  backdrop-filter: blur(3px);
  animation: dsh-sdh-fade 140ms ease-out;
}
.dsh-sdh-dialog {
  position: relative; z-index: 1; box-sizing: border-box;
  display: flex; flex-direction: column; width: min(420px, 100%); max-height: 100%;
  overflow: hidden; border-radius: 16px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.22);
  animation: dsh-sdh-rise 160ms ease-out;
}
.dsh-sdh-dialog:focus { outline: none; }
.dsh-sdh-header {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
  padding: 22px 24px 10px;
}
.dsh-sdh-title {
  display: flex; align-items: flex-start; gap: 8px; margin: 0;
  font-size: 16px; line-height: 24px; font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-sdh-title-icon { flex: none; margin-top: 3px; color: var(--dsw-alias-state-error-primary); }
.dsh-sdh-close {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; margin: -2px -4px 0 0; padding: 0;
  border: none; border-radius: 8px; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
.dsh-sdh-close:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.dsh-sdh-body {
  display: flex; flex-direction: column; gap: 12px; padding: 0 24px;
  font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary);
  overflow-y: auto;
}
.dsh-sdh-body p { margin: 0; }
.dsh-sdh-title-name { font-weight: 600; overflow-wrap: anywhere; }
.dsh-sdh-notice {
  padding: 10px 12px; border-radius: 10px;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 36%, transparent);
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px;
}
.dsh-sdh-hint { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
.dsh-sdh-status { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-sdh-error { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-sdh-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 20px 24px 24px; }
.dsh-sdh-btn {
  box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  height: 36px; padding: 0 14px; border-radius: 10px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px;
}
.dsh-sdh-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.dsh-sdh-btn:disabled { cursor: not-allowed; opacity: 0.45; }
.dsh-sdh-btn:focus-visible, .dsh-sdh-close:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-sdh-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent); }
@keyframes dsh-sdh-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes dsh-sdh-rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) { .dsh-sdh-mask, .dsh-sdh-dialog { animation: none; } }
`;

    function TrashGlyph({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false,
      },
      h('path', { d: 'M4 7h16' }),
      h('path', { d: 'M9 7V5.2A1.2 1.2 0 0 1 10.2 4h3.6A1.2 1.2 0 0 1 15 5.2V7' }),
      h('path', { d: 'M6.2 7l.9 11.2A1.8 1.8 0 0 0 8.9 20h6.2a1.8 1.8 0 0 0 1.8-1.8L17.8 7' }),
      h('path', { d: 'M10 11v5M14 11v5' }));
    }

    function CloseGlyph() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': true, focusable: false },
        h('path', { d: 'M3 3l8 8M11 3l-8 8' }));
    }

    /** All live dialog state belongs to this factory instance; nothing is global. */
    const listeners = new Set();
    let pending = null;
    let sequence = 0;
    function publishPending(next) {
      pending = next;
      for (const listener of [...listeners]) listener(pending);
    }
    function formatText(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => params && params[key] !== undefined ? String(params[key]) : whole);
    }

    return {
      inject: ['contextMenus', 'locale', 'slots', 'sessions', 'uiWorkspace'],
      apply(ctx) {
        // Visible labels come from the shared Client locale service.
        ctx.effect(() => ctx.locale.register(NS, MESSAGES), 'session-hard-delete: translations');
        let translate;
        try { translate = ctx.locale.bind(NS); } catch { translate = undefined; }
        const tr = (key, params = {}) => {
          let value;
          try { value = translate?.(key, params); } catch { value = undefined; }
          if (typeof value !== 'string' || value === key || value === `${NS}.${key}`) {
            const bundle = MESSAGES.en[key] ?? key;
            return formatText(bundle, params);
          }
          return formatText(value, params);
        };
        const errorText = (error) => {
          switch (error && error.code) {
            case 'SESSION_OPEN': return tr('errorOpen');
            case 'SESSION_RUNNING': return tr('errorRunning');
            case 'NOT_FOUND': return tr('errorNotFound');
            case 'NETWORK': return tr('errorNetwork');
            default: return error && typeof error.message === 'string' && error.message ? error.message : tr('errorUnknown');
          }
        };

        function HardDeleteDialog() {
          const [request, setRequest] = useState(pending);
          const [deleting, setDeleting] = useState(false);
          const [error, setError] = useState(null);
          const dialogRef = useRef(null);
          const cancelRef = useRef(null);
          const previousFocus = useRef(null);

          useEffect(() => {
            const onPending = (next) => { setRequest(next); setDeleting(false); setError(null); };
            listeners.add(onPending);
            setRequest(pending);
            return () => { listeners.delete(onPending); };
          }, []);

          const requestId = request?.requestId;
          useEffect(() => {
            if (requestId === undefined) return undefined;
            previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            const timer = setTimeout(() => { cancelRef.current?.focus(); }, 0);
            return () => {
              clearTimeout(timer);
              const target = previousFocus.current;
              if (target && target.isConnected) { try { target.focus({ preventScroll: true }); } catch { /* old trigger unmounted */ } }
            };
          }, [requestId]);

          const close = useCallback(() => { if (!deleting) publishPending(null); }, [deleting]);

          // The overlay is not the native Modal primitive, so it owns the
          // document-level keyboard and focus containment a modal needs.
          useEffect(() => {
            if (requestId === undefined) return undefined;
            const onKeyDown = (event) => {
              if (event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation();
                if (!deleting) publishPending(null);
                return;
              }
              if (event.key !== 'Tab') return;
              const root = dialogRef.current;
              if (!root) return;
              const focusable = Array.from(root.querySelectorAll('button:not([disabled])'));
              if (focusable.length === 0) { event.preventDefault(); root.focus({ preventScroll: true }); return; }
              const first = focusable[0], last = focusable[focusable.length - 1];
              const active = document.activeElement;
              const inside = active instanceof Node && root.contains(active);
              if (event.shiftKey) {
                if (!inside || active === first || active === root) { event.preventDefault(); last.focus(); }
              } else if (!inside || active === last) { event.preventDefault(); first.focus(); }
            };
            const onFocusIn = (event) => {
              const root = dialogRef.current;
              if (!root || (event.target instanceof Node && root.contains(event.target))) return;
              const first = root.querySelector('button:not([disabled])');
              (first ?? root).focus({ preventScroll: true });
            };
            document.addEventListener('keydown', onKeyDown, true);
            document.addEventListener('focusin', onFocusIn, true);
            return () => {
              document.removeEventListener('keydown', onKeyDown, true);
              document.removeEventListener('focusin', onFocusIn, true);
            };
          }, [requestId, deleting]);

          // While both buttons are disabled for the in-flight request, focus
          // the dialog itself so Escape/Tab still have a contained target.
          useEffect(() => {
            if (!deleting) return undefined;
            const timer = setTimeout(() => { dialogRef.current?.focus({ preventScroll: true }); }, 0);
            return () => clearTimeout(timer);
          }, [deleting]);

          if (request === null) return null;
          const titleText = request.title || tr('untitled');
          const count = request.subSessions || 0;

          const confirm = async () => {
            if (deleting) return;
            setDeleting(true); setError(null);
            try {
              const response = await fetch(`${API}/delete`, {
                method: 'POST', credentials: 'same-origin',
                headers: { 'content-type': 'application/json', 'x-dsh-session-hard-delete': '1' },
                body: JSON.stringify({ sessionId: request.sessionId, confirm: true }),
              });
              let payload = null;
              try { payload = await response.json(); } catch { payload = null; }
              if (!response.ok || !payload || payload.ok !== true) {
                const failure = new Error(payload?.error?.message || tr('errorUnknown'));
                failure.code = payload?.error?.code;
                throw failure;
              }
              const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
              const residue = Array.isArray(payload.residue) ? payload.residue : [];
              const incomplete = payload.complete === false || residue.length > 0;
              const leavingDeletedConversation = payload.wasResident === true && request.activeHere === true;
              publishPending(null);
              if (incomplete) {
                // Never paint this as success: the OS refused to erase staged
                // bytes, and the exact leftover directory is actionable.
                console.error('[session-hard-delete] deletion incomplete; leftover staging:', residue, warnings);
                const path = typeof residue[0]?.path === 'string' ? residue[0].path : '';
                ctx.contextMenus.notify(tr('cleanupIncomplete', { count: Math.max(1, residue.length), path }), false);
              } else if (warnings.length > 0) {
                console.warn('[session-hard-delete] deleted with cleanup warnings:', warnings);
                ctx.contextMenus.notify(warnings.some(w => w.startsWith('workspace registry'))
                  ? tr('deletedNeedsRefresh', { title: titleText })
                  : (count > 0 ? tr('deletedWithSubs', { title: titleText, count }) : tr('deleted', { title: titleText })), true);
              } else {
                ctx.contextMenus.notify(count > 0 ? tr('deletedWithSubs', { title: titleText, count }) : tr('deleted', { title: titleText }), true);
              }
              if (leavingDeletedConversation) {
                // The Host detached the resident Session; leave its now-dead
                // conversation surface and open a fresh Session instead.
                try { ctx.uiWorkspace.startSession(); } catch { /* the row is still gone; user can start another */ }
              }
            } catch (failure) {
              setDeleting(false);
              setError(errorText(failure));
            }
          };

          const bodyText = tr('deleteBody').split('{title}').flatMap((part, index) => (
            index === 0
              ? [part]
              : [h('span', { key: 'title-name', className: 'dsh-sdh-title-name' }, titleText), part]
          ));
          const header = h('div', { className: 'dsh-sdh-header' },
            h('h2', { id: 'dsh-sdh-dialog-title', className: 'dsh-sdh-title' },
              h('span', { className: 'dsh-sdh-title-icon' }, h(TrashGlyph, { size: 18 })),
              tr('deleteTitle')),
            h('button', {
              type: 'button', className: 'dsh-sdh-close', 'aria-label': tr('close'), title: tr('close'),
              disabled: deleting, onClick: close,
            }, h(CloseGlyph)));
          const body = h('div', { id: 'dsh-sdh-dialog-desc', className: 'dsh-sdh-body' },
            h('p', null, bodyText),
            count > 0 ? h('div', { className: 'dsh-sdh-notice', role: 'note' }, tr(count === 1 ? 'subsOne' : 'subsMany', { count })) : null,
            h('p', { className: 'dsh-sdh-hint' }, tr('explanation')),
            deleting ? h('div', { className: 'dsh-sdh-status', role: 'status', 'aria-live': 'polite' }, tr('deleting')) : null,
            error !== null ? h('div', { className: 'dsh-sdh-error', role: 'alert' }, error) : null);
          const footer = h('div', { className: 'dsh-sdh-footer' },
            h('button', { ref: cancelRef, type: 'button', className: 'dsh-sdh-btn', disabled: deleting, onClick: close }, tr('cancel')),
            h('button', {
              type: 'button', className: 'dsh-sdh-btn dsh-sdh-danger', disabled: deleting,
              'aria-busy': deleting, onClick: confirm,
            }, tr('confirm')));
          const dialog = h('div', {
            ref: dialogRef, tabIndex: -1, className: 'dsh-sdh-dialog', role: 'dialog',
            'aria-modal': true, 'aria-labelledby': 'dsh-sdh-dialog-title', 'aria-describedby': 'dsh-sdh-dialog-desc',
          }, header, body, footer);
          return h(React.Fragment, null,
            h('style', null, STYLES),
            h('div', { className: 'dsh-sdh-root', role: 'presentation' },
              h('div', { className: 'dsh-sdh-mask', 'aria-hidden': true, onClick: close }),
              dialog));
        }

        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon', key: ICON_KEY,
        }, TrashGlyph));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-hard-delete-confirm', order: 950,
        }, HardDeleteDialog));
        ctx.effect(() => () => { publishPending(null); }, 'session-hard-delete: dialog state');

        ctx.effect(() => ctx.contextMenus.register({
          id: 'sessionHardDelete.delete',
          target: 'session',
          order: 700,
          async resolve(target, signal) {
            let response;
            try {
              response = await fetch(`${API}/status?sessionId=${encodeURIComponent(target.sessionId)}`, {
                method: 'GET', credentials: 'same-origin', signal,
                headers: { 'x-dsh-session-hard-delete': '1' },
              });
            } catch { return []; }
            if (!response.ok) return [];
            let payload;
            try { payload = await response.json(); } catch { return []; }
            const status = payload && payload.ok === true ? payload.status : null;
            if (status === null || status.exists !== true) return [];
            if (status.deletable !== true) {
              // Keep the affordance discoverable but inert, and say why it is
              // unavailable instead of silently omitting the action.
              return [{
                id: 'delete-permanently-unavailable',
                label: tr(status.reason === 'running' ? 'menuRunning' : 'menuUnavailable'),
                icon: { key: ICON_KEY },
                danger: true,
                disabled: true,
                separatorBefore: true,
                afterContent: true,
              }];
            }
            return [{
              id: 'delete-permanently',
              label: tr('menuAction'),
              icon: { key: ICON_KEY },
              danger: true,
              separatorBefore: true,
              afterContent: true,
              run: () => {
                let activeHere = false;
                try {
                  const info = ctx.sessions.retainInfo(target.sessionId)?.getSnapshot?.();
                  activeHere = (info?.retainedFacets?.conversation ?? 0) > 0 || (info?.connectionCount ?? 0) > 0;
                } catch { /* status still protects running Sessions on the Host */ }
                publishPending({
                  requestId: ++sequence,
                  sessionId: target.sessionId,
                  title: status.title || target.displayTitle || undefined,
                  subSessions: Array.isArray(status.descendants) ? status.descendants.length : 0,
                  activeHere,
                });
              },
            }];
          },
        }), 'session-hard-delete: session menu action');
      },
    };
  },
});
