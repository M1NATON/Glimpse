// Parse a bounded TeX subset into native MathML. Unsupported input stays literal.
const symbols = new Map(Object.entries({alpha:'α',beta:'β',gamma:'γ',delta:'δ',theta:'θ',lambda:'λ',mu:'μ',sigma:'σ',pi:'π',omega:'ω',infty:'∞',sum:'∑',int:'∫',pm:'±',cdot:'⋅',times:'×',le:'≤',ge:'≥',neq:'≠',approx:'≈',to:'→'}))
function math(tag: string, ...children: (Element|string)[]) {
  const node = document.createElementNS('http://www.w3.org/1998/Math/MathML',tag)
  node.append(...children)
  return node
}
function formula(source: string) {
  const tokens = source.match(/\\[a-zA-Z]+|\d+(?:\.\d+)?|\S/gu) ?? []
  let i = 0
  function atom(depth: number): Element {
    const token = tokens[i++]
    if (depth > 24 || !token || ['}','^','_'].includes(token)) throw new Error()
    if (token === '{') {
      const group = row(depth+1)
      if (tokens[i++] !== '}') throw new Error()
      return group
    }
    if (token === '\\frac') return math('mfrac',atom(depth+1),atom(depth+1))
    if (token === '\\sqrt') return math('msqrt',atom(depth+1))
    const symbol = token.startsWith('\\') ? symbols.get(token.slice(1)) : token
    if (!symbol) throw new Error()
    return math(/^\d/.test(symbol) ? 'mn' : /\p{L}/u.test(symbol) ? 'mi' : 'mo',symbol)
  }
  function row(depth: number): Element {
    const group = math('mrow')
    while (i < tokens.length && tokens[i] !== '}') {
      const base = atom(depth)
      let sub: Element | undefined, sup: Element | undefined
      if (tokens[i] === '_') { i++; sub = atom(depth) }
      if (tokens[i] === '^') { i++; sup = atom(depth) }
      if (!sub && tokens[i] === '_') { i++; sub = atom(depth) }
      group.append(sub && sup ? math('msubsup',base,sub,sup) : sub ? math('msub',base,sub) : sup ? math('msup',base,sup) : base)
    }
    return group
  }
  const result = math('math',row(0))
  if (i !== tokens.length) throw new Error()
  return result
}

export function appendMath(target: HTMLElement, text: string) {
  let offset = 0
  if (target.tagName !== 'CODE') for (const match of text.matchAll(/\$\$([^$]{1,1024})\$\$|\\\((.{1,1024}?)\\\)|\\\[([\s\S]{1,1024}?)\\\]|\$([^\s$][^$\n]{0,512})\$/g)) {
    try {
      const node = formula((match[1] ?? match[2] ?? match[3] ?? match[4])!)
      if (match[1] || match[3]) node.setAttribute('display','block')
      target.append(text.slice(offset,match.index),node)
      offset = match.index + match[0].length
    } catch { /* leave original source */ }
  }
  target.append(text.slice(offset))
}
