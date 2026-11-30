let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export class ApiError extends Error {
  status: number;
  code: string;
  mfaRequired?: boolean;

  constructor(message: string, status: number, code = 'API_ERROR', mfaRequired = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.mfaRequired = mfaRequired;
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }

  const res = await fetch(path, { ...options, headers });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }

  if (!res.ok) {
    throw new ApiError(
      String(data.message || `Request failed (${res.status})`),
      res.status,
      String(data.code || 'API_ERROR'),
      Boolean(data.mfaRequired),
    );
  }
  return data as T;
}
