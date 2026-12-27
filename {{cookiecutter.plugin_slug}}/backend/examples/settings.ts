// Run with bash tests/compat.sh using the selected platform SDK.
import {strict as assert} from 'node:assert'
import {settings} from '@fuzzypeanut/sdk'

// Resolve validated settings for one member in one organization.
const topics = settings.mergeLists({
  server: ['announcements'],
  organization: ['events', 'announcements'],
  personal: ['birthdays'],
})
assert.deepEqual(topics, [
  {value: 'announcements', source: 'server'},
  {value: 'events', source: 'organization'},
  {value: 'birthdays', source: 'personal'},
])

const greeting = settings.resolveOverride({
  server: {value: 'Hello'},
  organization: {value: 'Welcome', locked: true},
  personal: {value: 'Hi'},
})
assert.deepEqual(greeting, {value: 'Welcome', locked: true, source: 'organization'})

// A tighter limit changes the page size without overwriting the saved choice.
const saved = 20
const server = {min: 1, max: 50}
const page = settings.resolveLimit({server, organization: {max: 10}}, saved)
assert.equal(page.value, 10)
assert.equal(page.maxSource, 'organization')
assert.equal(settings.resolveLimit({server}, saved).value, saved)

// Check a new write before saving it. Clearing the choice is still allowed.
const bounds = {min: page.min, max: page.max}
assert.deepEqual(settings.limitConflict(bounds, saved), {code: 'LIMIT_CONFLICT', min: 1, max: 10})
assert.equal(settings.limitConflict(bounds, null), null)
console.log('PASS settings example', topics, greeting, page)
