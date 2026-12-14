import type { Chat, Capture } from '../shared/types'
import { t } from './i18n.js'
import { el } from './render.js'
import { answerText } from './answer-text.js'

export function commands(templates: string) {
  const prompts = new Map(Object.entries(t.prompts))
  for (const line of templates.split('\n')) {
    const match = /^\/([\p{L}\d_-]{1,32})\s+(.+)$/u.exec(line.trim())
    if (match && !['new','clear'].includes(match[1]!)) prompts.set(match[1]!, match[2]!)
  }
  return prompts
}

export function exportText(chat: Chat, format: string) {
  if (format === 'json') return JSON.stringify({id:chat.id,title:chat.title,messages:chat.messages}, null, 2)
  const md = format === 'md'
  const escape = (s: string) => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  const parts = chat.messages.map(m => {
    const role = m.role === 'user' ? 'User' : 'Google AI'
    const text = m.role === 'user' ? m.text : answerText(m, md)
    if (md) return `## ${role}\n\n${m.role === 'user' ? text.replace(/^/gm,'    ') : text}`
    return `<h2>${role}</h2><pre>${escape(text)}</pre>`
  })
  if (md) return parts.join('\n\n')
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><title>${escape(chat.title)}</title><style>body{max-width:72ch;margin:auto;padding:2rem;font:16px/1.6 system-ui}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>${escape(chat.title)}</h1>${parts.join('')}`
}

export async function collage(files: File[]) {
  const canvas = el('canvas')
  const ctx = canvas.getContext('2d')!
  canvas.width = 1600
  canvas.height = files.length > 2 ? 1600 : 800
  ctx.fillStyle = 'white'
  ctx.fillRect(0,0,canvas.width,canvas.height)
  for (const [index,file] of files.entries()) {
    const bitmap = await createImageBitmap(file)
    const scale = 792 / Math.max(bitmap.width,bitmap.height)
    const w = bitmap.width*scale, h = bitmap.height*scale
    ctx.drawImage(bitmap, index%2*800+(800-w)/2, Math.floor(index/2)*800+(800-h)/2, w,h)
    bitmap.close()
  }
  return canvas.toDataURL('image/jpeg',0.93)
}

export async function editImage(root: HTMLElement, source: Capture, apply: (blob: Blob, send: boolean) => Promise<void>) {
  const img = el('img')
  img.src = source.data
  await img.decode()
  if (!root.isConnected) return
  const canvas = el('canvas')
  const ctx = canvas.getContext('2d')!
  function reset() {
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    ctx.drawImage(img,0,0)
  }
  reset()
  const toolbar = el('div','tool-grid')
  const preview = el('div','image-preview')
  preview.append(canvas)
  const actions = el('div','tool-grid image-actions')
  const hint = el('div','setting-help',t.reviewImage)
  root.replaceChildren(toolbar,preview,hint,actions)
  let mode = 'crop'
  for (const key of ['crop','blur','box','arrow'] as const) {
    const button = toolbar.appendChild(el('button','button',t[key]))
    button.onclick = () => {
      mode = key
      for (const item of toolbar.children) item.classList.toggle('primary',item === button)
    }
    if (mode === key) button.click()
  }
  toolbar.appendChild(el('button','button',t.resetImage)).onclick = reset
  for (const key of ['ocr','translate'] as const) {
    const shortcut = actions.appendChild(el('button','button',key === 'ocr' ? 'OCR' : t.modes.translate))
    shortcut.title = t.prompts[key]
    shortcut.onclick = () => {
      const field = document.querySelector<HTMLTextAreaElement>('#input')!
      field.value = t.prompts[key] + (field.value ? '\n' + field.value : '')
      field.dispatchEvent(new Event('input'))
      field.focus()
    }
  }
  for (const send of [false,true]) {
    const button = actions.appendChild(el('button',send ? 'button primary' : 'button',send ? t.sendImage : t.attachOnly))
    button.id = send ? 'send-image' : 'attach-only'
    button.onclick = () => {
      if (root.inert) return
      root.inert = true
      canvas.toBlob(async blob => {
        try {
          if (!blob) throw new Error()
          if (root.isConnected) await apply(blob,send)
        } catch { hint.textContent = t.actionFailed }
        finally { root.inert = false }
      }, 'image/jpeg', .95)
    }
  }
  const point = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect()
    return [Math.round(canvas.width*Math.min(1,Math.max(0,(e.clientX-r.left)/r.width))), Math.round(canvas.height*Math.min(1,Math.max(0,(e.clientY-r.top)/r.height)))] as const
  }
  canvas.onpointerdown = e => {
    const [x,y] = point(e)
    canvas.setPointerCapture(e.pointerId)
    const original = ctx.getImageData(0,0,canvas.width,canvas.height)
    const draw = (ev: PointerEvent, done: boolean) => {
      ctx.putImageData(original,0,0)
      const [a,b] = point(ev)
      const left = Math.min(x,a), top = Math.min(y,b), w = Math.abs(a-x), h = Math.abs(b-y)
      if (mode !== 'arrow' && (!w || !h)) return
      if (done && mode === 'crop') {
        const pixels = ctx.getImageData(left,top,w,h)
        canvas.width = w
        canvas.height = h
        ctx.putImageData(pixels,0,0)
      } else if (done && mode === 'blur') {
        ctx.save()
        ctx.beginPath()
        ctx.rect(left,top,w,h)
        ctx.clip()
        ctx.filter = 'blur(14px)'
        ctx.drawImage(canvas,0,0)
        ctx.restore()
      } else {
        ctx.lineWidth = Math.max(3,canvas.width/300)
        ctx.strokeStyle = '#ff4054'
        if (mode !== 'arrow') return ctx.strokeRect(left,top,w,h)
        const angle = Math.atan2(b-y,a-x)
        ctx.beginPath()
        ctx.moveTo(x,y)
        ctx.lineTo(a,b)
        for (const d of [-0.5,0.5]) {
          ctx.moveTo(a,b)
          ctx.lineTo(a-25*Math.cos(angle+d), b-25*Math.sin(angle+d))
        }
        ctx.stroke()
      }
    }
    canvas.onpointermove = ev => draw(ev,false)
    canvas.onpointerup = ev => draw(ev,true)
    canvas.onpointercancel = () => ctx.putImageData(original,0,0)
    canvas.onlostpointercapture = () => { canvas.onpointermove = canvas.onpointerup = canvas.onpointercancel = null }
  }
}
