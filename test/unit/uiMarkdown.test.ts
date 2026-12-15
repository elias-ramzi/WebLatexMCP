import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The page's own Markdown (`ui/js/md.js`), which shows Claude's answers: a formula stays as written.
describe('the page’s Markdown', () => {
  let md: (text: string) => string;

  beforeAll(async () => {
    // What `ui/js/dom.js` reads as it loads.
    vi.stubGlobal('location', { search: '' });
    vi.stubGlobal('window', {});
    const file = path.resolve('ui', 'js', 'md.js');
    ({ md } = (await import(pathToFileURL(file).href)) as { md: typeof md });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  const p = (html: string): string => `<p>${html}</p>`;

  it.each([
    'inline $a^*b^*$ here',
    'the operator $*$ and $*$ again',
    '$x_{i}$, $_a b_$ and $\\hat{x}_*y_*$',
    '\\(a^*b^*\\) and \\[c_*d_*\\]',
    '$$a^*b^* + __c__ + **d** + _e_$$',
    '10$^*$ and 2$x^*y^*$',
    '$2 x^*y^*$ and $0 = x^*y^* + 5$',
  ])('leaves math as written: %s', (text) => {
    expect(md(text)).toBe(p(text));
  });

  it('escapes the text of a formula', () => {
    expect(md('$a<b^*c^*$ & $$<b>*x*</b>$$')).toBe(
      p('$a&lt;b^*c^*$ &amp; $$&lt;b&gt;*x*&lt;/b&gt;$$'),
    );
  });

  it('keeps display math on several lines whole, whatever its lines begin with', () => {
    expect(md('The loss is\n$$\na^*b^*\n+ c^*d^*\n- e\n$$\nso *small*.')).toBe(
      p('The loss is<br>$$<br>a^*b^*<br>+ c^*d^*<br>- e<br>$$<br>so <em>small</em>.'),
    );
    expect(md('we get \\[\n- a^*b^*\n\\]\n- *one*')).toBe(
      p('we get \\[<br>- a^*b^*<br>\\]') + '<ul><li><em>one</em></li></ul>',
    );
    expect(md('1. Loss:\n   $$\n   a^*b^*\n   + c^*d^*\n   $$\n2. *next*')).toBe(
      '<ol><li>Loss: $$ a^*b^* + c^*d^* $$</li><li><em>next</em></li></ol>',
    );
  });

  it('leaves math as written in a heading, a quote and a table', () => {
    expect(md('# On $a^*b^*$')).toBe('<h1>On $a^*b^*$</h1>');
    expect(md('> $$\n> a^*b^*\n> $$')).toBe('<blockquote><p>$$<br>a^*b^*<br>$$</p></blockquote>');
    expect(md('| $a^*b^*$ |\n|---|\n| *x* $c_*d_*$ |')).toContain('<td><em>x</em> $c_*d_*$</td>');
  });

  it('still reads the emphasis and the links around a formula', () => {
    expect(md('*where $a^*b^*$ holds* and **$x^*$**, _$y_*$_')).toBe(
      p('<em>where $a^*b^*$ holds</em> and <strong>$x^*$</strong>, <em>$y_*$</em>'),
    );
    expect(md('$a^*$ *b* $c^*$')).toBe(p('$a^*$ <em>b</em> $c^*$'));
    expect(md('[the $a^*b^*$ case](https://example.com/a)')).toMatch(
      /^<p><a href="https:\/\/example\.com\/a"[^>]*>the \$a\^\*b\^\*\$ case<\/a><\/p>$/,
    );
  });

  it.each([
    ['costs $5 and $6 *today*', 'costs $5 and $6 <em>today</em>'],
    ['5$, *not* 10$.', '5$, <em>not</em> 10$.'],
    ['$6 *today*, or 5$', '$6 <em>today</em>, or 5$'],
    ['$1,000.50 is *not* 5$', '$1,000.50 is <em>not</em> 5$'],
    ['between $5-$10 *now*', 'between $5-$10 <em>now</em>'],
    ['**$5** to **$10**', '<strong>$5</strong> to <strong>$10</strong>'],
    ['\\$5 *or* \\$6', '\\$5 <em>or</em> \\$6'],
    ['**$HOME** and **$PATH**', '<strong>$HOME</strong> and <strong>$PATH</strong>'],
    ['costs $$ *a lot*', 'costs $$ <em>a lot</em>'],
    ['$5 a *month*, then $x_*y_*$', '$5 a <em>month</em>, then $x_*y_*$'],
  ])('takes no amount of money or shell variable for math: %s', (text, html) => {
    expect(md(text)).toBe(p(html));
  });

  it('never takes a code span or an address into a formula', () => {
    expect(md('`$a^*b^*$` and *so*')).toBe(p('<code>$a^*b^*$</code> and <em>so</em>'));
    expect(md('$5 (*cheap*) and `x$`')).toBe(p('$5 (<em>cheap</em>) and <code>x$</code>'));
    expect(md('costs $5 [here](https://example.com/$c) *now*')).toMatch(
      /^<p>costs \$5 <a href="https:\/\/example\.com\/\$c"[^>]*>here<\/a> <em>now<\/em><\/p>$/,
    );
    expect(md('```\n$$\n*a* $$\n```')).toContain('<pre><code>$$\n*a* $$</code></pre>');
  });

  it('ends no block for a $$ that is never closed', () => {
    expect(md('a $$ b\n- *c*\n\n*d* $$')).toBe(
      p('a $$ b') + '<ul><li><em>c</em></li></ul>' + p('<em>d</em> $$'),
    );
  });

  it('reads the links on every line of a paragraph', () => {
    const a = (n: number): string =>
      `<a href="https://example.com/${n}" target="_blank" rel="noopener noreferrer">l${n}</a>`;
    expect(
      md('[l1](https://example.com/1)\n[l2](https://example.com/2)\n[l3](https://example.com/3)'),
    ).toBe(p(`${a(1)}<br>${a(2)}<br>${a(3)}`));
  });

  it('renders ordinary emphasis as before', () => {
    expect(md('**a** __b__ *c* _d_ ~~e~~ snake_case_name 2 * 3 * 4')).toBe(
      p('<strong>a</strong> __b__ <em>c</em> <em>d</em> <del>e</del> snake_case_name 2 * 3 * 4'),
    );
  });
});
