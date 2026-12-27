import { useQuery } from '@tanstack/react-query';
import { ApiError, type AdminApi } from '../api/client';
import type { AdminList, GrantableRole } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { describeError } from '../errors/ErrorBanner';

/** Every admin list sits under this key, so one write refreshes them all. */
export const adminKey = ['admin'] as const;

export function useAdminList<T>(name: string, read: (client: AdminApi) => Promise<AdminList<T>>) {
  const { client } = useAuth();
  return useQuery({ queryKey: [...adminKey, name], queryFn: () => read(client) });
}

// Used by more than one part of the page. The other lists belong to one section each.
export const useAdminHumans = () => useAdminList('humans', (client) => client.adminHumans());
export const useAdminRooms = () => useAdminList('rooms', (client) => client.adminRooms());

export const ROLE_LABEL: Record<GrantableRole, string> = { member: 'Member', room_manager: 'Room manager' };

const PROVIDER_LABEL: Record<string, string> = {
  'sigil:passkey': 'Passkey',
  'https://github.com': 'GitHub',
  'https://accounts.google.com': 'Google',
};
export const providerLabel = (issuer: string) => PROVIDER_LABEL[issuer] ?? issuer;

const GONE = 'That is no longer there. The list is up to date now.';
const SENTENCE: Record<string, string> = {
  ROUTE_NOT_AUTHORIZED: 'Only the relay operator can use this page.',
  NOT_FOUND: GONE,
  HUMAN_NOT_FOUND: GONE,
  HUMAN_REVOKED: 'This person’s access was revoked, so it can’t change here.',
  HUMAN_ALREADY_SUSPENDED: 'They were already suspended.',
  HUMAN_NOT_SUSPENDED: 'They were not suspended.',
};

/** The relay answers admin refusals with a code and no reason, so the words are here. */
export function describeAdminError(error: unknown, refusals: Record<string, string> = {}): string {
  const code = error instanceof ApiError ? error.code : '';
  return refusals[code] ?? SENTENCE[code] ?? describeError(error);
}
