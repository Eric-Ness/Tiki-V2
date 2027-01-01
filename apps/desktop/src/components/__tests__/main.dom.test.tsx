// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import './dom';

vi.mock('../../App.tsx', () => ({ default: () => <p>the app</p> }));

it('puts the app into the page', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  await import('../../main');
  expect((await screen.findByText('the app')).parentElement!.id).toBe('root');
});
