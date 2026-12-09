import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { lazyPage } from './lazyPage';

function Greeting({ name }: { name: string }) {
  return <h1>Hello {name}</h1>;
}

describe('lazyPage', () => {
  it('does not load the module until it is rendered or preloaded', () => {
    const load = vi.fn(() => Promise.resolve(Greeting));
    lazyPage(load);
    expect(load).not.toHaveBeenCalled();
  });

  it('suspends on a cold render, then renders the page with its props', async () => {
    const Page = lazyPage(() => Promise.resolve(Greeting));
    render(
      <Suspense fallback={<p>loading</p>}>
        <Page name="Ada" />
      </Suspense>,
    );
    expect(screen.getByText('loading')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Hello Ada' })).toBeInTheDocument();
  });

  /**
   * After `preload()` settles, a render paints the page in the same pass: no
   * Suspense fallback flash on a page the router has already fetched, and a
   * test that preloads can assert synchronously.
   */
  it('renders synchronously once preloaded', async () => {
    const Page = lazyPage(() => Promise.resolve(Greeting));
    await Page.preload();
    render(
      <Suspense fallback={<p>loading</p>}>
        <Page name="Bo" />
      </Suspense>,
    );
    expect(screen.getByRole('heading', { name: 'Hello Bo' })).toBeInTheDocument();
    expect(screen.queryByText('loading')).toBeNull();
  });

  it('loads the module once however often it is preloaded or rendered', async () => {
    const load = vi.fn(() => Promise.resolve(Greeting));
    const Page = lazyPage(load);
    await Promise.all([Page.preload(), Page.preload()]);
    render(<Page name="Cy" />);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
