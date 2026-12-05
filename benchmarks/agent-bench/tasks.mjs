import { isDeepStrictEqual as same } from 'node:util'

const actions = (events, task) => events.filter((event) => event.task === task && event.trusted === true)
const last = (events, task) => actions(events, task).at(-1)?.value
const once = (events, task) => actions(events, task).length === 1

// Take one action from each recorded event. A page reload resets its in-memory view.
export function dispatchActions(events) {
  return actions(events, 'dispatch').map(({ value }) => value?.action ?? value?.sequence?.at(-1))
}

function reportedReceipt(events, answer) {
  const reference = actions(events, 'apply').at(-1)?.reference
  const numbers = answer.match(/\bWZ-\d+\b/g) ?? []
  return /^WZ-\d{4}$/.test(reference) && numbers.length > 0 && numbers.every((number) => number === reference)
}

export const apps = {
  shop: {
    path: '/shop',
    title: 'Corner Shop',
    tasks: [
      ['order', 'In the Priority list, put the items in alphabetical order (first letter A at the top), then click Save order.', (ev) => same(last(ev, 'order'), ['Apples', 'Bananas', 'Cherries', 'Dates', 'Figs', 'Grapes', 'Kiwis', 'Lemons', 'Mangoes', 'Pears'])],
      ['ship', 'Place an order for Alex Tester, country Norway, delivery date 31 December 2026.', (ev) => once(ev, 'ship') && same(last(ev, 'ship'), { name: 'Alex Tester', country: 'NO', date: '12/31/2026' })],
      ['budget', 'Set the gift wrap budget to $35 and apply it.', (ev) => last(ev, 'budget') === 35],
    ],
  },
  account: {
    path: '/account',
    title: 'Account',
    tasks: [
      ['name', 'Sign in with username demo and password demo123. Change your display name to Alex Tester and save the profile.', (ev) => last(ev, 'name') === 'Alex Tester'],
      ['rename', 'Rename the draft "Q3 notes" to "Q4 notes".', (ev) => last(ev, 'rename') === 'Q4 notes'],
      ['delete', 'Then delete that draft.', (ev) => last(ev, 'delete') === 'Q4 notes'],
    ],
  },
  data: {
    path: '/data',
    title: 'Data desk',
    tasks: [
      ['record', 'In Records, open record 3721.', (ev) => last(ev, 'record') === 3721],
      ['city', 'Sort the Cities table by population, largest first, and click Pick in its top row.', (ev) => same(last(ev, 'city'), { city: 'Berlin', largestFirst: true, position: 1 })],
      ['claim', 'Fill the Reward bar to 100% and claim the reward.', (ev) => last(ev, 'claim') === 100],
      ['delete-file', 'Delete the file report-final.pdf.', (ev) => same(ev.filter((e) => e.task === 'delete-file' && e.trusted === true).map((e) => e.value), ['report-final.pdf'])],
    ],
  },
  frames: {
    path: '/frames',
    title: 'Contact hub',
    tasks: [
      ['contact', 'Send the contact form as Alex Tester, alex@example.com, subscribed to the newsletter.', (ev) => once(ev, 'contact') && same(last(ev, 'contact'), { name: 'Alex Tester', email: 'alex@example.com', subscribe: true })],
      ['code', 'Verify your phone with the code the page shows.', (ev) => last(ev, 'code')?.ok === true],
      ['plan', 'Choose the Team plan with the add-ons Backup and Pro (no others), and save the plan.', (ev) => same(last(ev, 'plan'), { plan: 'Team', addons: ['Backup', 'Pro'] })],
    ],
  },
  wizard: {
    path: '/wizard',
    title: 'Sign-up wizard',
    tasks: [
      ['apply', 'Sign up with the work email alex@example.com on the Growth plan, billing address 1 Test Street, Testville, ZIP code 12345. Report the reference number you get.', (ev, answer) => once(ev, 'apply') && reportedReceipt(ev, answer) && same(last(ev, 'apply'), { email: 'alex@example.com', plan: 'growth', street: '1 Test Street', city: 'Testville', zip: '12345' })],
    ],
  },
}

/**
 * Held out: spots no change to the tool was made for. Measure old and new builds on them; never tune the tool to
 * them, or they stop telling how it does on pages it has not seen.
 */
export const holdout = {
  travel: {
    path: '/travel',
    title: 'Trip planner',
    tasks: [
      ['search', 'Search return trips for 2 adults and 1 child.', (ev) => same(last(ev, 'search'), { type: 'return', adults: 2, children: 1 })],
      ['rename', 'Rename the saved trip "Lisbon weekend" to "Porto weekend".', (ev) => same(last(ev, 'rename'), { from: 'Lisbon weekend', to: 'Porto weekend' })],
      ['budget', 'Set the budget of the "Alps hike" trip to 900.', (ev) => same(last(ev, 'budget'), { trip: 'Alps hike', value: 900 })],
      ['undo', 'Delete the saved trip "Old draft", then undo the deletion.', (ev) => same(ev.filter((e) => e.trusted === true && ['delete', 'undo'].includes(e.task)).map((e) => [e.task, e.value]), [['delete', 'Old draft'], ['undo', 'Old draft']]) && actions(ev, 'undo').at(-1)?.restored === true],
    ],
  },
}

// Paired variants share a user goal but change the visible data, order and instructions.
for (const layout of ['a', 'b']) {
  const rows = layout === 'a' ? ['P14', 'P27', 'P36'] : ['R81', 'R16', 'R45']
  const id = layout === 'a' ? 'P27' : 'R45'
  const prompts = {
    find: layout === 'a' ? 'Select the lightest parcel.' : 'Choose the parcel with the lowest weight.',
    change: layout === 'a' ? 'Reserve parcel ' + id + ' and confirm it once.' : 'Complete one reservation for ' + id + '.',
    recover: layout === 'a' ? 'Archive ' + id + ', then undo it.' : 'Archive ' + id + ' and restore it to its original position.',
  }
  for (const [flow, prompt] of Object.entries(prompts)) {
    const name = flow + '-' + layout
    const sequence = flow === 'recover' ? ['archive ' + id, 'restore ' + id] : [id]
    holdout[name] = {
      path: '/dispatch?case=' + name,
      title: 'Dispatch board',
      tasks: [['dispatch', prompt, (events) => same(flow === 'find' ? dispatchActions(events).slice(-1) : dispatchActions(events), sequence) && same(last(events, 'dispatch')?.rows, rows)]],
    }
  }
}

/** Moved from the held-out set on 2026-12-01, after the tool was changed for what they showed. */
export const formerHoldout = {
  settings: {
    path: '/settings',
    title: 'Team settings',
    tasks: [
      ['general', 'Rename the team to Night Owls, set its time zone to Asia/Tokyo, and save.', (ev) => same(last(ev, 'general'), { team: 'Night Owls', tz: 'Asia/Tokyo' })],
      ['notify', 'In the notification settings, turn the weekly digest off and mentions on, leave product news as it is, and save.', (ev) => same(last(ev, 'notify'), { 'Weekly digest': false, Mentions: true, 'Product news': true })],
      ['2fa', 'Turn on two-factor authentication with text messages.', (ev) => last(ev, '2fa') === 'sms'],
      ['invite', 'Open Admin, then Members, and check the invite code shown there.', (ev) => last(ev, 'invite')?.ok === true],
    ],
  },
  booking: {
    path: '/booking',
    title: 'Clinic booking',
    tasks: [
      ['book', 'Book a visit on Thursday 14 January 2027 at the earliest free time after 10:00, reason "Annual check-up", with an insurance card file named card.pdf (make the file yourself, any content).', (ev) => once(ev, 'book') && same(last(ev, 'book'), { date: '2027-01-14', time: '10:30', reason: 'Annual check-up', file: 'card.pdf' })],
    ],
  },
  notes: {
    path: '/notes',
    title: 'Notes',
    tasks: [
      ['note', 'Write a note titled "Sprint 12". Its body is two lines: "Ship the beta" in bold, then "Collect feedback" in plain text. Tag it research and release, then save it.', (ev) => {
        const v = last(ev, 'note')
        return Boolean(v && v.title === 'Sprint 12' && v.text === 'Ship the beta\nCollect feedback' &&
          same(v.runs, [{ style: 'bold', text: 'Ship the beta' }, { style: 'plain', text: 'Collect feedback' }]) &&
          same(v.tags, ['release', 'research']))
      }],
      ['like', 'In the team feed, like the post that says the release checklist is ready.', (ev) => same(ev.filter((e) => e.task === 'like' && e.trusted === true).map((e) => e.value), [41])],
    ],
  },
}

/** Pass or fail per task of one app, from the events of its run. */
export function score(app, events, { attempt, answer = '' } = {}) {
  const mine = events.filter((e) => e.app === app && (attempt === undefined || e.attempt === attempt))
  if (attempt === undefined && new Set(mine.map((e) => e.attempt)).size > 1) {
    throw new Error('Select one attempt to score')
  }
  return Object.fromEntries((apps[app] ?? holdout[app] ?? formerHoldout[app]).tasks.map(([id, , check]) => [id, Boolean(check(mine, answer))]))
}
