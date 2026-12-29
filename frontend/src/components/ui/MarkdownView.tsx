import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export interface MarkdownViewProps {
  content: string;
  className?: string;
}

// Strict XSS boundary: never attach rehype-raw or dangerouslySetInnerHTML.
export function MarkdownView({ content, className = '' }: MarkdownViewProps) {
  return (
    <div className={`mv-prose ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children, ...props }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              {...props}
            >
              {children}
            </a>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
