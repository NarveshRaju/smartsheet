import axios from 'axios';
import { prisma } from './db.js';
import { decrypt, encrypt } from './crypto.service.js';
import { withRetry } from '../utils/apiRetry.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const SMARTSHEET_API = 'https://api.smartsheet.com/2.0';

async function getAccessToken(userId: string): Promise<string> {
  const account = await prisma.oAuthAccount.findUnique({
    where: { userId_provider: { userId, provider: 'smartsheet' } },
  });

  if (!account) {
    throw Object.assign(new Error('Smartsheet account not connected'), { statusCode: 401 });
  }

  // Check if token needs refresh
  if (account.tokenExpiresAt && account.tokenExpiresAt.getTime() < Date.now() + 60_000) {
    logger.debug('Refreshing Smartsheet access token');
    const refreshToken = account.refreshToken ? decrypt(account.refreshToken) : null;
    if (!refreshToken) {
      throw Object.assign(new Error('No Smartsheet refresh token available'), { statusCode: 401 });
    }

    const response = await axios.post('https://api.smartsheet.com/2.0/token', null, {
      timeout: 20_000,
      params: {
        grant_type: 'refresh_token',
        client_id: env.SMARTSHEET_CLIENT_ID,
        client_secret: env.SMARTSHEET_CLIENT_SECRET,
        refresh_token: refreshToken,
      },
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    const { access_token, refresh_token: newRefresh, expires_in } = response.data;

    await prisma.oAuthAccount.update({
      where: { id: account.id },
      data: {
        accessToken: encrypt(access_token),
        refreshToken: newRefresh ? encrypt(newRefresh) : account.refreshToken,
        tokenExpiresAt: new Date(Date.now() + expires_in * 1000),
      },
    });

    return access_token;
  }

  return decrypt(account.accessToken);
}

function apiClient(token: string) {
  return axios.create({
    baseURL: SMARTSHEET_API,
    timeout: 20_000,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
}

export function getSmartsheetAuthUrl(state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.SMARTSHEET_CLIENT_ID,
    redirect_uri: env.SMARTSHEET_REDIRECT_URI,
    scope: 'READ_SHEETS WRITE_SHEETS ADMIN_WEBHOOKS',
    state,
  });
  return `https://app.smartsheet.com/b/authorize?${params.toString()}`;
}

export async function handleSmartsheetCallback(code: string) {
  const response = await axios.post('https://api.smartsheet.com/2.0/token', null, {
    params: {
      grant_type: 'authorization_code',
      client_id: env.SMARTSHEET_CLIENT_ID,
      client_secret: env.SMARTSHEET_CLIENT_SECRET,
      code,
      redirect_uri: env.SMARTSHEET_REDIRECT_URI,
    },
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  return response.data;
}

export async function listSheets(userId: string) {
  const token = await getAccessToken(userId);
  return withRetry(async () => {
    const client = apiClient(token);
    const response = await client.get('/sheets', {
      params: { includeAll: true },
    });
    return (response.data.data || []).map((sheet: any) => ({
      id: sheet.id.toString(),
      name: sheet.name,
      accessLevel: sheet.accessLevel,
      modifiedAt: sheet.modifiedAt,
    }));
  });
}

export async function getSheetColumns(userId: string, sheetId: string) {
  const token = await getAccessToken(userId);
  return withRetry(async () => {
    const client = apiClient(token);
    const response = await client.get(`/sheets/${sheetId}/columns`);
    return (response.data.data || []).map((col: any) => ({
      id: col.id.toString(),
      title: col.title,
      type: col.type,
      index: col.index,
      primary: col.primary || false,
    }));
  });
}

function normalizeSmartsheetRow(row: any, columnById: Map<any, any>) {
  const cells: Record<string, any> = {};
  for (const cell of row.cells || []) {
    const col: any = columnById.get(cell.columnId);
    if (col) {
      cells[col.id.toString()] = {
        value: cell.value,
        displayValue: cell.displayValue,
        objectValue: cell.objectValue,
        hasFormula: Boolean(cell.formula || col.formula),
        isSystem: Boolean(col.systemColumnType),
        columnType: col.type,
        columnTitle: col.title,
        format: cell.format || cell.conditionalFormat || (typeof cell.format === 'object' ? cell.format?.conditionalFormat : undefined),
      };
    }
  }
  return {
    id: row.id.toString(),
    rowNumber: row.rowNumber,
    parentId: row.parentId ? row.parentId.toString() : undefined,
    format: row.format || row.conditionalFormat || (typeof row.format === 'object' ? row.format?.conditionalFormat : undefined),
    cells,
    modifiedAt: row.modifiedAt,
  };
}

export async function getSheetRows(userId: string, sheetId: string) {
  const token = await getAccessToken(userId);
  return withRetry(async () => {
    const client = apiClient(token);
    const response = await client.get(`/sheets/${sheetId}`, {
      params: { level: 2, include: 'objectValue,format' },
    });
    const columns = response.data.columns || [];
    const rows = response.data.rows;
    if (!Array.isArray(rows)) throw new Error('Incomplete Smartsheet response; refusing to reconcile deletions');
    if (response.data.totalRowCount !== undefined && rows.length !== response.data.totalRowCount) throw new Error('Partial sheet response; refusing to reconcile deletions');
    const columnById = new Map(columns.map((c: any) => [c.id, c]));

    return rows.map((row: any) => normalizeSmartsheetRow(row, columnById));
  });
}

export async function getRow(userId: string, sheetId: string, rowId: string) {
  const token = await getAccessToken(userId);
  return withRetry(async () => {
    const client = apiClient(token);
    const response = await client.get(`/sheets/${sheetId}`, {
      params: { level: 2, include: 'objectValue,format', rowIds: rowId },
    });
    const columns = response.data.columns || [];
    const row = response.data.rows?.[0];
    if (!row) return null;

    const columnById = new Map(columns.map((c: any) => [c.id, c]));
    return normalizeSmartsheetRow(row, columnById);
  });
}

export async function addSheetRows(userId: string, sheetId: string, rowsToAdd: any[]): Promise<any[]> {
  if (!rowsToAdd.length) return [];
  const token = await getAccessToken(userId);
  const client = apiClient(token);
  const sheetRes = await withRetry(() => client.get(`/sheets/${sheetId}/columns`));
  const columns = sheetRes.data.data || [];
  const columnById = new Map(columns.map((c: any) => [c.id, c]));

  const created: any[] = [];
  for (let i = 0; i < rowsToAdd.length; i += 100) {
    const chunk = rowsToAdd.slice(i, i + 100);
    const response = await withRetry(() => client.post(`/sheets/${sheetId}/rows`, chunk));
    const inserted = response.data?.result || [];
    for (const r of inserted) {
      created.push(normalizeSmartsheetRow(r, columnById));
    }
  }
  return created;
}

export async function deleteSheetRows(userId: string, sheetId: string, rowIds: string[]): Promise<void> {
  if (!rowIds.length) return;
  const token = await getAccessToken(userId);
  const client = apiClient(token);
  for (let i = 0; i < rowIds.length; i += 100) {
    const chunk = rowIds.slice(i, i + 100);
    await withRetry(() =>
      client.delete(`/sheets/${sheetId}/rows`, {
        params: { ids: chunk.join(','), ignoreRowsNotFound: true },
      })
    );
  }
}

export async function getCurrentUser(userId: string) {
  const token = await getAccessToken(userId);
  return withRetry(async () => {
    const client = apiClient(token);
    const response = await client.get('/users/me');
    return response.data;
  });
}
