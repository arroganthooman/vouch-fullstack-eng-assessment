// All source text is inserted with textContent, never innerHTML: logs may contain HTML.

const $ = (id) => document.getElementById(id)
const GROUPS = [
  ['act', 'Act now'],
  ['pending', 'Pending'],
  ['fyi', 'FYI'],
]
const STATE_LABEL = {
  new_tonight: 'New tonight',
  still_open: 'Still open',
  newly_resolved: 'Newly resolved',
  resolved_earlier: 'Resolved earlier',
}
const FLAG_LABEL = {
  conflict: 'Conflicting records',
  incomplete: 'Incomplete entry',
  ambiguous_date: 'Unclear date',
  untrusted_instruction: 'Contains instructions - not followed',
}

let feed = null
let inFlight = null

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') node.textContent = v
    else if (k === 'class') node.className = v
    else node.setAttribute(k, v)
  }
  for (const c of children) if (c) node.append(c)
  return node
}

async function loadFeed() {
  if (feed) return feed
  const [eventsRes, proseRes] = await Promise.all([fetch('/data/events.json'), fetch('/data/night-logs.md')])
  if (!eventsRes.ok || !proseRes.ok) throw new Error('Could not load the sample feed')
  const data = await eventsRes.json()
  feed = {
    hotel: { id: data.hotel.id, name: data.hotel.name, timezone: data.hotel.timezone },
    events: data.events,
    proseText: await proseRes.text(),
  }
  $('hotel-name').textContent = `${feed.hotel.name} - night-shift handover`
  return feed
}

function setLoading(on) {
  $('generate').disabled = on
  $('status').replaceChildren(...(on ? [el('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Generating handover...'] : []))
}

function showError(message) {
  $('error-text').textContent = message
  $('error').hidden = false
}

async function generate() {
  const morningDate = $('morning').value
  if (!morningDate) return
  inFlight?.abort()
  const controller = new AbortController()
  inFlight = controller
  $('error').hidden = true
  $('result').hidden = true
  $('warnings').hidden = true
  setLoading(true)
  try {
    const f = await loadFeed()
    const res = await fetch('/handover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...f, morningDate }),
      signal: controller.signal,
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const retryAfter = res.headers.get('retry-after')
      const detail = body.issues ? ` (${body.issues.map((i) => `${i.path}: ${i.message}`).join('; ')})` : ''
      throw new Error(
        `${body.error ?? `Request failed (${res.status})`}${detail}${retryAfter ? ` Try again in ${retryAfter}s.` : ''}${body.requestId ? ` [request ${body.requestId}]` : ''}`,
      )
    }
    render(body)
  } catch (err) {
    if (err.name === 'AbortError') return
    showError(err.message || 'Network error')
  } finally {
    if (inFlight === controller) {
      inFlight = null
      setLoading(false)
    }
  }
}

function render(h) {
  $('warning-list').replaceChildren(...h.warnings.map((w) => el('li', { text: w })))
  $('warnings').hidden = h.warnings.length === 0
  $('meta').textContent = `Shift ending ${h.morningDate} 07:00 - ${h.items.length} items${h.cached ? ' (cached)' : ''} - request ${h.requestId}`
  const groups = GROUPS.map(([key, title]) => {
    const items = h.items.filter((i) => i.priority === key)
    return el('section', { class: `group ${key}` }, [
      el('h2', {}, [title, ' ', el('span', { class: 'count', text: `(${items.length})` })]),
      ...(items.length ? items.map((i) => renderItem(i, h.sources)) : [el('p', { class: 'hint', text: 'None.' })]),
    ])
  })
  $('groups').replaceChildren(...groups)
  $('result').hidden = false
}

function renderItem(item, sources) {
  const tags = el('div', { class: 'tags' }, [
    el('span', { class: 'tag', text: STATE_LABEL[item.state] ?? item.state }),
    item.flag ? el('span', { class: 'tag flag', text: FLAG_LABEL[item.flag] ?? item.flag }) : null,
  ])
  const details = el('details', {}, [
    el('summary', { text: `Sources (${item.refs.length})` }),
    ...item.refs.map((id) => renderSource(id, sources[id])),
  ])
  return el('article', { class: 'item' }, [tags, el('p', { text: item.text }), details])
}

function renderSource(id, s) {
  if (!s) return el('div', { class: 'source', text: `${id}: source missing` })
  const when = s.timestamp ?? (s.morningDate ? `prose log, night ending ${s.morningDate}` : '')
  const head = [id, s.kind === 'prose' ? 'free-text log' : 'event', when, s.room ? `room ${s.room}` : ''].filter(Boolean).join(' - ')
  return el('div', { class: 'source' }, [
    el('div', { class: 'head', text: head }),
    el('pre', { text: s.text }),
    s.translation ? el('p', { class: 'translation', text: `Machine translation (unverified): ${s.translation}` }) : null,
  ])
}

$('morning').value = '2026-05-30'
$('controls').addEventListener('submit', (e) => {
  e.preventDefault()
  generate()
})
$('retry').addEventListener('click', generate)
generate()
