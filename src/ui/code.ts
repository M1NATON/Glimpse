const languages = new Map([
  ["ts", "TypeScript"], ["js", "JavaScript"], ["py", "Python"], ["json", "JSON"],
  ["html", "HTML"], ["css", "CSS"], ["sql", "SQL"], ["sh", "Shell"], ["rs", "Rust"],
  ["go", "Go"], ["java", "Java"], ["cpp", "C++"], ["cs", "C#"], ["c", "C"],
])
const aliases = new Map([["bash", "sh"], ["zsh", "sh"], ["csharp", "cs"], ["golang", "go"]])
for (const [ext, name] of languages) aliases.set(name.toLowerCase(), ext)

export function languageOfCode(language: string, text: string) {
  const sample = text.slice(0, 4096)
  let hint = language.trim().toLowerCase()
  if (!hint) {
    if (/^\s*(?:async +)?def +\w+\(|^\s*from +[\w.]+ +import /m.test(sample)) hint = "py"
    else if (/^\s*(?:export +)?(?:interface +\w+|type +\w+ *=|(?:const|let) +\w+ *:)/m.test(sample)) hint = "ts"
    else if (/^\s*(?:export +)?(?:const |let |function |console\.log\()/m.test(sample)) hint = "js"
    else if (/^\s*(?:select |insert into |create table |update .* set )/i.test(sample)) hint = "sql"
    else if (/^\s*<(?:!doctype html|html\b)/i.test(sample)) hint = "html"
    else if (/^#!.*\b(?:ba|z)?sh\b/.test(sample)) hint = "sh"
  }
  const extension = aliases.get(hint) ?? hint
  return { label: languages.get(extension) ?? language, extension: languages.has(extension) ? extension : "txt" }
}

// Highlight a small set of tokens. Keep large snippets cheap and preserve every character.
export function highlight(node: HTMLElement, text: string, extension: string) {
  if (extension === "txt" || text.length > 50000) {
    node.textContent = text
    return
  }
  const hashComments = extension === "py" || extension === "sh"
  const tokens = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`|\/\/|#|--|\b(?:async|await|break|case|class|const|continue|def|else|export|false|fn|for|from|func|function|if|import|in|interface|let|new|null|none|print|public|return|select|static|struct|true|type|var|void|where|while|yield|\d+(?:\.\d+)?)\b/gi
  let offset = 0
  for (let match; (match = tokens.exec(text));) {
    const token = match[0]
    const comment = hashComments ? token === "#" : extension === "sql" ? token === "--" : token === "//"
    if (comment) {
      const newline = text.indexOf("\n", tokens.lastIndex)
      tokens.lastIndex = newline < 0 ? text.length : newline
    } else if (token === "#" || token === "--" || token === "//") continue
    const span = document.createElement("span")
    span.className = comment ? "comment" : /^["'`]/.test(token) ? "literal" : "keyword"
    span.textContent = text.slice(match.index, tokens.lastIndex)
    node.append(text.slice(offset, match.index), span)
    offset = tokens.lastIndex
  }
  node.append(text.slice(offset))
}
