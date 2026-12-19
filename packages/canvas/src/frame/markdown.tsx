/**
 * Safe, zero-dependency lightweight Markdown renderer for canvas cards.
 */
import React from 'react';

function renderInline(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let last = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      parts.push(text.slice(last, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code key={key++} className="pc-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(<em key={key++}>{token.slice(1, -1)}</em>);
    }
    last = regex.lastIndex;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export const MiniMarkdown: React.FC<{ text: string }> = React.memo(({ text }) => {
  const lines = (text || '').split('\n');
  const blocks: React.ReactNode[] = [];
  let listItems: React.ReactNode[] = [];
  let codeLines: string[] | null = null;
  let key = 0;

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push(
        <ul key={key++} className="pc-md-ul">
          {listItems}
        </ul>,
      );
      listItems = [];
    }
  };

  for (const raw of lines) {
    if (raw.trim().startsWith('```')) {
      flushList();
      if (codeLines === null) {
        codeLines = [];
      } else {
        blocks.push(
          <pre key={key++} className="pc-md-pre">
            <code>{codeLines.join('\n')}</code>
          </pre>,
        );
        codeLines = null;
      }
      continue;
    }
    if (codeLines !== null) {
      codeLines.push(raw);
      continue;
    }

    const line = raw.trim();
    if (!line) {
      flushList();
      continue;
    }

    if (line.startsWith('### ')) {
      flushList();
      blocks.push(
        <h4 key={key++} className="pc-md-h3">
          {renderInline(line.slice(4))}
        </h4>,
      );
    } else if (line.startsWith('## ')) {
      flushList();
      blocks.push(
        <h3 key={key++} className="pc-md-h2">
          {renderInline(line.slice(3))}
        </h3>,
      );
    } else if (line.startsWith('# ')) {
      flushList();
      blocks.push(
        <h2 key={key++} className="pc-md-h1">
          {renderInline(line.slice(2))}
        </h2>,
      );
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      listItems.push(<li key={key++}>{renderInline(line.slice(2))}</li>);
    } else if (/^\d+\.\s+/.test(line)) {
      listItems.push(<li key={key++}>{renderInline(line.replace(/^\d+\.\s+/, ''))}</li>);
    } else if (line.startsWith('> ')) {
      flushList();
      blocks.push(
        <blockquote key={key++} className="pc-md-quote">
          {renderInline(line.slice(2))}
        </blockquote>,
      );
    } else {
      flushList();
      blocks.push(
        <p key={key++} className="pc-md-p">
          {renderInline(line)}
        </p>,
      );
    }
  }

  flushList();
  if (codeLines !== null) {
    blocks.push(
      <pre key={key++} className="pc-md-pre">
        <code>{codeLines.join('\n')}</code>
      </pre>,
    );
  }

  if (blocks.length === 0) {
    return <div className="pc-md-empty">双击卡片编辑 Markdown…</div>;
  }
  return <div className="pc-md">{blocks}</div>;
});
