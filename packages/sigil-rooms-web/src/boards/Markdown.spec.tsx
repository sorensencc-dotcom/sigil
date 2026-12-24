import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown } from './Markdown';

describe('Markdown', () => {
  it('renders headings, lists, code and emphasis', () => {
    const { container } = render(<Markdown text={'# Plan\n\nRun **all** of `npm test`:\n- one\n- [x] two\n\n1. first\n\n```\n# not a heading\n```\n> quoted'} />);
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument();
    expect(container.querySelector('strong')).toHaveTextContent('all');
    expect(container.querySelector('p code')).toHaveTextContent('npm test');
    expect([...container.querySelectorAll('ul li')].map((li) => li.textContent)).toEqual(['one', '☑ two']);
    expect(container.querySelector('ol li')).toHaveTextContent('first');
    expect(container.querySelector('pre')).toHaveTextContent('# not a heading');
    expect(container.querySelector('blockquote')).toHaveTextContent('quoted');
  });

  it('shows where a labelled link goes and opens it without a referrer', () => {
    render(<Markdown text="See [the bank](https://evil.example/x) or https://ok.example/y." />);
    const [labelled, bare] = screen.getAllByRole('link');
    expect(labelled).toHaveAttribute('href', 'https://evil.example/x');
    expect(labelled).toHaveTextContent('the bank (evil.example)');
    expect(labelled).toHaveAttribute('rel', 'noopener noreferrer');
    expect(bare).toHaveAttribute('href', 'https://ok.example/y');
  });

  it('leaves HTML, images and other schemes as text', () => {
    const { container } = render(<Markdown text={'<img src=x onerror=alert(1)> [x](javascript:alert(1)) ![pic](https://t.example/p.png)'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(container).toHaveTextContent('<img src=x onerror=alert(1)>');
  });

  it('stays quick on hostile input', () => {
    const started = performance.now();
    render(<Markdown text={'['.repeat(8000) + '*'.repeat(8000)} />);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
