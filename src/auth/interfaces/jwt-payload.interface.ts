import { UserRole } from '../../entities/user.entity';

export interface JwtPayload {
  sub: string;
  email: string | null;
  phone?: string;
  role: UserRole;
  /** Assigned Hub ID for hub-scoped DISPATCHER accounts (1 Dispatcher = 1 Hub). */
  depotId?: string | null;
  type?: 'access' | 'refresh';
}
