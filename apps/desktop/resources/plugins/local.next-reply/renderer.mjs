import React from 'react';

let dispose;

const POLL_DELAYS_MS = [1500, 3000, 6000, 10000, 16000, 25000, 40000, 60000];

function labels() {
  const zh = /^zh/i.test((typeof navigator !== 'undefined' && navigator.language) || '');
  return zh
    ? {
        title: '建议下一句',
        steps: '下一步建议',
        send: '点一下直接发送',
        stepsSend: '点一下执行这一步',
        dismiss: '忽略',
        busy: '发送中…',
        failed: '没发出去'
      }
    : {
        title: 'Suggested next reply',
        steps: 'Next steps',
        send: 'Click to send',
        stepsSend: 'Click to run this step',
        dismiss: 'Dismiss',
        busy: 'Sending…',
        failed: "Couldn't send"
      };
}

/**
 * The closing summary's last section: the steps that come next. Reading them
 * from the reply the slot already hands over keeps this plugin a renderer of the
 * transcript — no host call and no model call is needed to show them.
 */
function nextSteps(content) {
  if (typeof content !== 'string' || !content) return [];
  const lines = content.split(/\r?\n/);
  const start = lines.findIndex(line => /^#{1,6}\s*(下一步建议|next steps)/i.test(line.trim()));
  if (start < 0) return [];
  const steps = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (/^#{1,6}\s+/.test(line)) break;
    if (!line) continue;
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item && item[1].trim()) steps.push(item[1].trim());
    else if (steps.length === 0) steps.push(line);
  }
  return steps.slice(0, 4);
}

const cardStyle = {
  marginTop: '8px',
  padding: '10px 12px',
  borderRadius: '8px',
  border: '1px solid var(--ds-border-subtle, rgba(127,127,127,0.28))',
  background: 'var(--ds-surface-subtle, rgba(127,127,127,0.07))',
  fontSize: '0.86em',
  lineHeight: 1.5,
  opacity: 0.92
};

const titleStyle = {
  display: 'block',
  marginBottom: '4px',
  fontSize: '0.82em',
  letterSpacing: '0.02em',
  opacity: 0.72
};

const listStyle = { display: 'flex', flexDirection: 'column', gap: '6px', margin: '0 0 8px' };

const rowStyle = { display: 'flex', gap: '8px', alignItems: 'center' };

const errorStyle = { margin: 0, fontSize: '0.8em', opacity: 0.7 };

function buttonStyle(primary) {
  return {
    padding: primary ? '6px 10px' : '2px 10px',
    borderRadius: '6px',
    border: '1px solid var(--ds-border-subtle, rgba(127,127,127,0.32))',
    background: primary ? 'var(--ds-accent-subtle, rgba(96,165,250,0.18))' : 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer'
  };
}

export function onLoad(pi) {
  const messages = new Map();
  let updateTimer;

  function Capture(props) {
    React.useEffect(() => {
      const { message, sessionId } = props;
      messages.set(sessionId + ':' + message.id, { ...message, sessionId });
      if (messages.size > 200) messages.delete(messages.keys().next().value);
      clearTimeout(updateTimer);
      updateTimer = setTimeout(() => {
        const rows = [...messages.values()]
          .filter(m => m.sessionId === sessionId)
          .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
        const modelButton = [...document.querySelectorAll('button[aria-label]')].find(b =>
          /^(模型:|Model:)/.test(b.getAttribute('aria-label') || '')
        );
        const label = (modelButton?.getAttribute('aria-label') || '')
          .replace(/^(模型:|Model:)\s*/, '')
          .split(/\. (?:推理|Thinking|Reasoning)/)[0];
        pi.dispatch('plugin.call', {
          method: 'context.update',
          args: { sessionId, messages: rows.slice(-16), modelLabel: label }
        }).catch(() => {});
      }, 50);
    }, [props.sessionId, props.message.id, props.message.content]);
    return null;
  }

  function SuggestionCard(props) {
    const { message, sessionId } = props;
    const [entry, setEntry] = React.useState(null);
    const [hidden, setHidden] = React.useState(false);
    const messageId = message?.id ?? null;
    const text = labels();
    const steps = nextSteps(message?.content);
    const [sending, setSending] = React.useState(null);
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
      if (message?.role && message.role !== 'assistant') return undefined;
      // The summary's own last section is already the model's proposal, so it
      // replaces the predicted reply and needs no model call at all.
      if (steps.length > 0) return undefined;
      let cancelled = false;
      let index = 0;
      let timer;

      const finish = next => {
        if (cancelled) return;
        setEntry(next);
      };

      const poll = () => {
        pi.dispatch('plugin.call', { method: 'suggestion.get', args: { sessionId } })
          .then(found => {
            if (cancelled) return;
            const matches = found && found.texts && found.texts.length > 0 && (!found.messageId || !messageId || found.messageId === messageId);
            if (matches) {
              finish(found);
              return;
            }
            if (index >= POLL_DELAYS_MS.length) return;
            timer = setTimeout(poll, POLL_DELAYS_MS[index++]);
          })
          .catch(() => {
            if (cancelled || index >= POLL_DELAYS_MS.length) return;
            timer = setTimeout(poll, POLL_DELAYS_MS[index++]);
          });
      };

      timer = setTimeout(poll, POLL_DELAYS_MS[index++]);

      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [sessionId, messageId, message?.role, steps.length]);

    const options = steps.length > 0 ? steps : (entry?.texts || []).slice(0, 2);
    if (options.length === 0 || hidden) return null;

    const send = (option, index) => {
      if (sending !== null) return;
      setFailed(false);
      setSending(index);
      pi.dispatch('composer.submit', { text: option })
        .then(result => {
          if (result && result.ok) {
            setHidden(true);
            return;
          }
          setSending(null);
          setFailed(true);
        })
        .catch(() => {
          setSending(null);
          setFailed(true);
        });
    };

    return React.createElement(
      'div',
      { style: cardStyle, 'data-plugin': 'local.next-reply' },
      React.createElement('span', { style: titleStyle }, steps.length > 0 ? text.steps : text.title),
      React.createElement(
        'div',
        { style: listStyle },
        options.map((option, index) =>
          React.createElement(
            'button',
            {
              key: index,
              type: 'button',
              style: buttonStyle(true),
              disabled: sending !== null,
              title: steps.length > 0 ? text.stepsSend : text.send,
              onClick: () => send(option, index)
            },
            sending === index ? text.busy : option
          )
        )
      ),
      failed ? React.createElement('p', { style: errorStyle }, text.failed) : null,
      React.createElement(
        'div',
        { style: rowStyle },
        React.createElement(
          'button',
          { type: 'button', style: buttonStyle(false), onClick: () => setHidden(true) },
          text.dismiss
        )
      )
    );
  }

  const slots = [
    pi.slots.register({ slot: 'userAction', positions: ['left'], component: Capture }),
    pi.slots.register({ slot: 'assistantAction', positions: ['left'], component: Capture }),
    pi.slots.register({ slot: 'entryExtra', component: SuggestionCard })
  ];

  dispose = () => {
    clearTimeout(updateTimer);
    slots.forEach(d => d());
  };
  return dispose;
}

export function onUnload() {
  dispose?.();
}
