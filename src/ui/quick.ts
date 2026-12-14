import { t, useStrings } from './i18n.js'
import { answerText } from './answer-text.js'
import type { Answer, ErrorCode } from '../shared/types'

type State = {selection?: string; language?: string; answer?: Answer; done?: boolean; error?: ErrorCode; captcha?: boolean}
declare global {
  interface Window { quick: { ask(text: string): void; close(): void; listen(fn: (state: State) => void): void } }
}
const input = document.querySelector('textarea')!
const result = document.querySelector('output')!
const hint = document.querySelector('small')!
const button = document.querySelector<HTMLButtonElement>('#send')!
const close = document.querySelector<HTMLButtonElement>('#close')!
const modes = document.querySelector('nav')!
const instruction = document.querySelector('#instruction span')!
const language = document.querySelector('select')!
let mode: keyof typeof t.modes = 'ask'
language.onchange = () => preview()
function query() {
  const prefix = mode === 'translate' ? `${t.translateTo} ${language.value}` : instruction.textContent
  return `${prefix}\n${input.value.trim()}`
}
function preview() {
  instruction.textContent = mode === 'ask' ? t.quickPrompt : mode === 'translate' ? t.translateTo : t.prompts[mode]
  language.hidden = mode !== 'translate'
  for (const item of modes.children) item.setAttribute('aria-pressed', String((item as HTMLElement).dataset.mode === mode))
  const tooLong = query().length > 2000
  input.hidden = false
  result.hidden = true
  button.disabled = !input.value.trim() || tooLong
  button.textContent = t.quickSend
  hint.textContent = tooLong ? t.quickLong : t.quickHint
}
input.oninput = preview
close.onclick = () => window.quick.close()
button.onclick = () => {
  if (input.hidden) { preview(); input.focus(); return }
  if (button.disabled) return
  input.hidden = true
  result.hidden = false
  result.textContent = t.waiting
  hint.textContent = 'Esc · ' + t.close
  button.hidden = true
  window.quick.ask(query())
}
window.onkeydown = event => {
  if (event.key === 'Escape') window.quick.close()
  if (event.key === 'Enter' && event.target === input && !event.shiftKey && !event.isComposing && !event.repeat) {
    event.preventDefault()
    button.click()
  }
}
window.quick.listen(state => {
  if (state.selection !== undefined) {
    useStrings(state.language || 'auto')
    document.querySelector('span')!.textContent = t.quickTitle
    close.title = t.close
    input.placeholder = t.quickPaste
    input.setAttribute('aria-label', t.quickTitle)
    input.value = state.selection
    language.setAttribute('aria-label', t.translateTo)
    for (const key of Object.keys(t.modes) as (keyof typeof t.modes)[]) {
      const action = modes.appendChild(document.createElement('button'))
      action.dataset.mode = key
      action.textContent = t.modes[key]
      action.onclick = () => { mode = key; preview(); input.focus() }
    }
    preview()
    input.focus()
    input.setSelectionRange(0, 0)
    input.scrollTop = 0
  }
  if (state.captcha) result.textContent = t.captcha
  if (state.error) result.textContent = t.errors[state.error]
  if (state.answer) result.textContent = answerText({...state.answer, sources: []}, false) || t.errors.empty
  if (state.done || state.error) {
    button.hidden = false
    button.textContent = t.quickEdit
  }
})
