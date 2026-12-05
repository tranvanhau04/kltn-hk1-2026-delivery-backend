import { UserRole } from '../../entities/user.entity';

export interface JwtPayload {
  sub: string;
  email: string | null;
  phone?: string;
  role: UserRole;
  type?: 'access' | 'refresh';
}
