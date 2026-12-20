/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { ViewMode } from '@/components/ViewMode';
import DocsPage from './docs/page';
import { TosContent } from './tos/TosContent';
import { SearchView } from './search/SearchView';
import AdminPage from './admin/page';
import { getAdminStats, getAdminPastes } from '@/lib/api';

jest.mock('./admin/admin.css', () => ({}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/lib/api', () => ({
  getAdminStats: jest.fn().mockRejectedValue(new Error('no')),
  getAdminPastes: jest.fn(),
  getAdminFiles: jest.fn(),
  deleteAdminPaste: jest.fn(),
  deleteAdminFile: jest.fn(),
  purgeExpired: jest.fn(),
  getAdminReports: jest.fn(),
  updateAdminReportStatus: jest.fn(),
  deleteAdminReport: jest.fn(),
  getAdminBackups: jest.fn(),
  createAdminBackup: jest.fn(),
  restoreRecentAdminBackup: jest.fn(),
  restoreUploadedAdminBackup: jest.fn(),
  getAdminBackupDownloadUrl: jest.fn(),
}));

const hits = {
  query: 'hello',
  pastes: [{ slug: 'abc', title: 'Hello paste', language: 'go' }],
  files: [{ slug: 'f1', filename: 'hello.txt', mime_type: 'text/plain', size_bytes: 2048 }],
  errorMsg: '',
};

test('modern docs switch sections and keep page chrome', () => {
  render(<DocsPage />);
  expect(screen.getByRole('heading', { name: 'API documentation' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'New paste' })).toHaveAttribute('href', '/new');
  fireEvent.click(screen.getByRole('button', { name: /create a paste/i }));
  expect(screen.getByRole('heading', { name: 'Create a Paste' })).toBeVisible();
  expect(screen.queryByText('API_ROUTES.LOG')).toBeNull();
});

test('classic docs keep the terminal interface', () => {
  render(
    <ViewMode legacy>
      <DocsPage />
    </ViewMode>,
  );
  expect(screen.getByRole('heading', { name: 'API DOCUMENTATION' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'New paste' })).toBeNull();
});

test('modern terms use the new layout; classic stays terminal', () => {
  const { rerender, container } = render(<TosContent />);
  expect(screen.getByRole('heading', { name: 'Terms of Service' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Acceptance' })).toHaveAttribute('href', '#terms-1');
  expect(container.querySelector('.dc-page')).not.toBeNull();
  rerender(
    <ViewMode legacy>
      <TosContent />
    </ViewMode>,
  );
  expect(screen.getByRole('heading', { name: '> TERMS OF SERVICE' })).toBeVisible();
  expect(container.querySelector('.dc-page')).toBeNull();
});

test('search modern lists pastes and files, with empty and error states', () => {
  const { rerender } = render(<SearchView {...hits} />);
  expect(screen.getByRole('link', { name: /Hello paste/ })).toHaveAttribute('href', '/abc');
  expect(screen.getByRole('link', { name: /hello\.txt/ })).toHaveAttribute('href', '/f/f1');
  expect(screen.getByRole('search')).toBeVisible();
  expect(screen.getByText('2 results')).toBeVisible();
  rerender(<SearchView {...hits} query="" pastes={[]} files={[]} />);
  expect(screen.getByText(/Type a keyword/)).toBeVisible();
  rerender(<SearchView {...hits} errorMsg="Search failed." />);
  expect(screen.getByRole('alert')).toHaveTextContent('Search failed.');
});

test('search classic keeps terminal results', () => {
  render(
    <ViewMode legacy>
      <SearchView {...hits} />
    </ViewMode>,
  );
  expect(screen.getByRole('heading', { name: 'SEARCH_RESULTS' })).toBeVisible();
  expect(screen.getByText('PASTES (1)')).toBeVisible();
});

test('admin gate renders inside the page shell in modern and bare in classic', () => {
  const { container, unmount } = render(<AdminPage />);
  expect(screen.getByRole('heading', { name: 'Admin access' })).toBeVisible();
  expect(screen.getByLabelText('Admin token')).toHaveAttribute('type', 'password');
  expect(container.querySelector('.dc-page .dc-admin')).not.toBeNull();
  unmount();
  const legacy = render(
    <ViewMode legacy>
      <AdminPage />
    </ViewMode>,
  );
  expect(legacy.container.querySelector('.dc-page')).toBeNull();
});

test('admin overview shows pending reports once, with a labelled search and logout', async () => {
  (getAdminStats as jest.Mock).mockResolvedValue({
    total_pastes: 80,
    total_files: 4,
    total_bytes: 10 * 1024 ** 3,
    pending_reports: 2,
  });
  (getAdminPastes as jest.Mock).mockResolvedValue({ pastes: [], total: 80 });
  render(<AdminPage />);
  fireEvent.change(screen.getByLabelText('Admin token'), { target: { value: 'fixture-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByRole('button', { name: 'Reports 2' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Most viewed pastes' })).toBeVisible();
  expect(screen.getByText('10 GB')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Pastes 80' }));
  expect(screen.getByRole('searchbox', { name: 'Search pastes' })).toBeVisible();
  fireEvent.click(await screen.findByRole('button', { name: /next/i }));
  expect(await screen.findByText('Page 2 of 2')).toBeVisible();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'query' } });
  expect(await screen.findByText('Page 1 of 2')).toBeVisible();
  expect(getAdminPastes).toHaveBeenLastCalledWith('fixture-only', 50, 0, 'query');
  fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
  expect(screen.getByLabelText('Admin token')).toBeVisible();
});