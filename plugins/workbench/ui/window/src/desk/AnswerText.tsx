/** Render examples, output and diffs literally. Only recorded line references are interactive. */
export function AnswerText({ text, open }: {text: string; open?: (line: number) => void}) {
  const blocks = text.split(/(^`{3,}[^\n]*\n[\s\S]*?(?:^`{3,}[ \t]*$|(?![\s\S])))/gm);
  return <>{blocks.map((block, index) => {
    if (block.startsWith('```')) {
      const body = block.slice(block.indexOf('\n') + 1).replace(/^\s*`{3,}[ \t]*$/m, '');
      return <pre key={index} className="ct-answer-code"><code>{body}</code></pre>;
    }
    const parts = block.replace(/^\s*[-*]\s+/gm, '• ').split(/(\*\*[^*]+\*\*|`[^`]+`|\bL[1-9]\d{0,8}\b)/g);
    return <span key={index}>{parts.map((part, i) => {
      if (part.startsWith('**') && part.endsWith('**')) return <b key={i}>{part.slice(2, -2)}</b>;
      if (part.startsWith('`') && part.endsWith('`')) return <code key={i} className="ct-inline-code">{part.slice(1, -1)}</code>;
      if (open && /^L[1-9]\d*$/.test(part)) return <button type="button" className="ct-act" key={i} title={`Open recorded line ${part.slice(1)}`} onClick={() => open(Number(part.slice(1)))}>{part}</button>;
      return part;
    })}</span>;
  })}</>;
}
