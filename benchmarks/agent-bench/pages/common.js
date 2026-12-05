// Reports an outcome to the bench server. trusted: the user's own click led to it (not a script).
const benchAttempt = new URL(top.location.href).searchParams.get('attempt')
window.benchWrites = new Set()
window.report = (task, value, event, evidence = {}) => {
  const write = fetch('/api/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...evidence, attempt: benchAttempt, app: document.body.dataset.app, task, value, trusted: event?.isTrusted === true }),
    keepalive: true,
  }).then(response => {
    if (!response.ok) throw Error('Could not record fixture outcome')
  })
  window.benchWrites.add(write)
  write.then(() => window.benchWrites.delete(write), () => {})
  return write
}
