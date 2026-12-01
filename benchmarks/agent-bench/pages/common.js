// Reports an outcome to the bench server. trusted: the user's own click led to it (not a script).
window.report = (task, value, event) =>
  fetch('/api/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app: document.body.dataset.app, task, value, trusted: event ? event.isTrusted : null }),
  }).catch(() => {})
