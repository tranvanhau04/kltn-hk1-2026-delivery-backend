import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { User, UserRole, UserStatus } from '../entities/user.entity';
import { PasswordReset } from '../entities/password-reset.entity';
import { LoginDto } from './dto/login.dto';
import { RegisterCustomerDto } from './dto/register-customer.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { JwtPayload } from './interfaces/jwt-payload.interface';
import { MailService } from '../mail/mail.service';

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(PasswordReset)
    private readonly passwordResetRepository: Repository<PasswordReset>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly dataSource: DataSource,
  ) {}

  private normalizePhone(raw: string): string {
    const cleaned = raw.replace(/[\s.-]/g, '').trim();
    if (cleaned.startsWith('+84')) {
      return `0${cleaned.slice(3)}`;
    }
    return cleaned;
  }

  private toSafeUser(user: User) {
    return {
      id: user.id,
      fullName: user.fullName,
      email: user.email ?? null,
      phone: user.phone,
      role: user.role,
      depotId: user.depotId ?? null,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  private async issueTokenPair(user: User) {
    const accessPayload: JwtPayload = {
      sub: user.id,
      email: user.email ?? null,
      phone: user.phone,
      role: user.role,
      depotId: user.depotId ?? null,
      type: 'access',
    };

    const refreshPayload: JwtPayload = {
      sub: user.id,
      email: user.email ?? null,
      phone: user.phone,
      role: user.role,
      depotId: user.depotId ?? null,
      type: 'refresh',
    };

    const refreshSecret = this.configService.get<string>('JWT_REFRESH_SECRET');
    const refreshExpiresIn = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') || '7d';

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(accessPayload),
      this.jwtService.signAsync(refreshPayload, {
        secret: refreshSecret,
        expiresIn: refreshExpiresIn as `${number}d` | `${number}h` | `${number}s`,
      }),
    ]);

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.configService.get<string>('JWT_EXPIRES_IN') || '1d',
      user: this.toSafeUser(user),
    };
  }

  /**
   * Register a new CUSTOMER account (phone required, email optional).
   */
  async registerCustomer(dto: RegisterCustomerDto) {
    const normalizedPhone = this.normalizePhone(dto.phone);
    const normalizedEmail = dto.email ? dto.email.trim().toLowerCase() : null;

    const existingPhone = await this.userRepository.findOne({
      where: { phone: normalizedPhone },
    });
    if (existingPhone) {
      throw new ConflictException('Số điện thoại đã được sử dụng');
    }

    if (normalizedEmail) {
      const existingEmail = await this.userRepository.findOne({
        where: { email: normalizedEmail },
      });
      if (existingEmail) {
        throw new ConflictException('Email đã được sử dụng');
      }
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const customer = this.userRepository.create({
      id: crypto.randomUUID(),
      fullName: dto.fullName.trim(),
      phone: normalizedPhone,
      email: normalizedEmail,
      passwordHash,
      role: UserRole.CUSTOMER,
      status: UserStatus.ACTIVE,
    });

    try {
      const savedUser = await this.userRepository.save(customer);
      return this.issueTokenPair(savedUser);
    } catch (error: unknown) {
      const errCode = (error as { code?: string })?.code;
      if (errCode === 'ER_DUP_ENTRY') {
        throw new ConflictException('Số điện thoại hoặc email đã được sử dụng');
      }
      throw error;
    }
  }

  /**
   * Validate user credentials against database by email or phone number.
   * Loads passwordHash explicitly via QueryBuilder since select: false on the entity.
   */
  async validateUser(identifier: string, pass: string): Promise<User> {
    const trimmed = identifier.trim();
    const isEmail = trimmed.includes('@');

    const qb = this.userRepository.createQueryBuilder('user').addSelect('user.passwordHash');
    if (isEmail) {
      qb.where('user.email = :email', { email: trimmed.toLowerCase() });
    } else {
      qb.where('user.phone = :phone', { phone: this.normalizePhone(trimmed) });
    }

    const user = await qb.getOne();

    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isMatch = await bcrypt.compare(pass, user.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('User account is not active');
    }

    return user;
  }

  /**
   * Login user (email or phone) and issue Access Token + Refresh Token.
   */
  async login(loginDto: LoginDto) {
    const identifier =
      loginDto.identifier?.trim() || loginDto.email?.trim() || loginDto.phone?.trim() || '';
    if (!identifier) {
      throw new BadRequestException('Email or phone number is required');
    }

    const user = await this.validateUser(identifier, loginDto.password);
    return this.issueTokenPair(user);
  }

  /**
   * Get sanitized profile for the authenticated user (all roles including CUSTOMER).
   */
  async getProfile(userId: string) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('User account is not active');
    }

    return {
      sub: user.id,
      ...this.toSafeUser(user),
    };
  }

  /**
   * Update profile for the authenticated user (only own fullName, phone, email).
   * Cannot alter role, id, status, or passwordHash.
   */
  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('User account is not active');
    }

    if (dto.fullName !== undefined) {
      user.fullName = dto.fullName.trim();
    }

    if (dto.phone !== undefined) {
      const normalizedPhone = this.normalizePhone(dto.phone);
      if (normalizedPhone !== user.phone) {
        const existingPhone = await this.userRepository.findOne({
          where: { phone: normalizedPhone },
        });
        if (existingPhone && existingPhone.id !== user.id) {
          throw new ConflictException('Số điện thoại đã được sử dụng');
        }
        user.phone = normalizedPhone;
      }
    }

    if (dto.email !== undefined) {
      if (dto.email === null) {
        if (user.role !== UserRole.CUSTOMER) {
          throw new BadRequestException('Tài khoản nội bộ bắt buộc phải có email');
        }
        user.email = null;
      } else {
        const normalizedEmail = dto.email.trim().toLowerCase();
        if (normalizedEmail !== user.email) {
          const existingEmail = await this.userRepository.findOne({
            where: { email: normalizedEmail },
          });
          if (existingEmail && existingEmail.id !== user.id) {
            throw new ConflictException('Email đã được sử dụng');
          }
          user.email = normalizedEmail;
        }
      }
    }

    user.updatedAt = new Date();

    try {
      const saved = await this.userRepository.save(user);
      return {
        sub: saved.id,
        ...this.toSafeUser(saved),
      };
    } catch (error: unknown) {
      const errCode = (error as { code?: string })?.code;
      if (errCode === 'ER_DUP_ENTRY') {
        throw new ConflictException('Số điện thoại hoặc email đã được sử dụng');
      }
      throw error;
    }
  }

  /**
   * Handle Forgot Password request (KLTN-36).
   * - Normalizes email
   * - Neutral OWASP response for non-existent or inactive accounts
   * - Revokes previous active reset requests
   * - Generates 6-digit OTP (crypto) and random token (crypto)
   * - Stores SHA-256 hashes of OTP and token
   * - Dispatches email notification
   */
  async forgotPassword(dto: ForgotPasswordDto) {
    const neutralResponse = {
      statusCode: 200,
      message: 'If this email is registered in our system, a password reset code has been sent.',
    };

    const normalizedEmail = dto.email.trim().toLowerCase();

    // Look up user
    const user = await this.userRepository.findOne({
      where: { email: normalizedEmail },
    });

    // Neutral response if user does not exist or is not ACTIVE (OWASP Email Enumeration Protection)
    if (!user || user.status !== UserStatus.ACTIVE) {
      return neutralResponse;
    }

    // Revoke all previous unused reset requests for this email
    await this.passwordResetRepository.update(
      { email: normalizedEmail, isUsed: false },
      { isUsed: true },
    );

    // Generate cryptographic 6-digit OTP and 32-byte hex token
    const otp = crypto.randomInt(100000, 1000000).toString();
    const token = crypto.randomBytes(32).toString('hex');

    // SHA-256 hash before storing in database
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const expireMinutes =
      Number(this.configService.get<string>('RESET_PASSWORD_EXPIRES_MINUTES')) || 15;
    const expiresAt = new Date(Date.now() + expireMinutes * 60 * 1000);

    const resetRecord = this.passwordResetRepository.create({
      id: crypto.randomUUID(),
      email: normalizedEmail,
      otpHash,
      tokenHash,
      expiresAt,
      isUsed: false,
    });

    await this.passwordResetRepository.save(resetRecord);

    // Construct web reset link
    const frontendUrl =
      this.configService.get<string>('FRONTEND_RESET_PASSWORD_URL') ||
      'http://localhost:3000/reset-password';
    const resetLink = `${frontendUrl}?token=${token}&email=${encodeURIComponent(normalizedEmail)}`;

    const isDev =
      (this.configService.get<string>('NODE_ENV') || '').trim().toLowerCase() === 'development';

    // Dispatch email with fallback/mock mechanism
    try {
      await this.mailService.sendPasswordResetEmail(normalizedEmail, otp, resetLink);
    } catch (error: unknown) {
      console.warn(
        `[MailService] Failed to send email to ${normalizedEmail}. Error: ${(error as Error).message}`,
      );
      if (isDev) {
        console.log(`[Mock] Reset link for ${normalizedEmail}: ${resetLink}`);
        return {
          statusCode: 200,
          message:
            'Hướng dẫn khôi phục mật khẩu đã được gửi đến email (đã log ra console ở môi trường dev)',
        };
      }
      return neutralResponse;
    }

    if (isDev && process.env.ALLOW_DEBUG_OTP === 'true') {
      return {
        statusCode: 200,
        message:
          'Hướng dẫn khôi phục mật khẩu đã được gửi đến email (đã log ra console ở môi trường dev)',
        debugOtp: otp,
        debugResetLink: resetLink,
      };
    }

    return neutralResponse;
  }

  /**
   * Handle Reset Password request (KLTN-37).
   * - Enforces exactly one of otp or token
   * - Hashes code with SHA-256
   * - Executes in a Database Transaction with Pessimistic Locking (SELECT ... FOR UPDATE)
   * - Atomically verifies reset record, checks user ACTIVE, hashes new password with bcrypt,
   *   updates users table, and revokes/consumes all reset records for this email.
   */
  async resetPassword(dto: ResetPasswordDto) {
    // 1. Enforce exactly one of otp or token
    if ((!dto.otp && !dto.token) || (dto.otp && dto.token)) {
      throw new BadRequestException('Provide either otp or token, but not both');
    }

    const normalizedEmail = dto.email.trim().toLowerCase();
    const rawCode = dto.otp ? dto.otp.trim() : dto.token!.trim();
    const codeHash = crypto.createHash('sha256').update(rawCode).digest('hex');

    // 2. Database Transaction with Atomicity & Pessimistic Locking
    return await this.dataSource.transaction(async (manager) => {
      const qb = manager
        .getRepository(PasswordReset)
        .createQueryBuilder('pr')
        .setLock('pessimistic_write')
        .where('pr.email = :email', { email: normalizedEmail })
        .andWhere('pr.isUsed = :isUsed', { isUsed: false });

      if (dto.otp) {
        qb.andWhere('pr.otpHash = :codeHash', { codeHash });
      } else {
        qb.andWhere('pr.tokenHash = :codeHash', { codeHash });
      }

      const resetRecord = await qb.getOne();

      if (!resetRecord) {
        throw new BadRequestException('Invalid or expired reset code');
      }

      if (new Date() > resetRecord.expiresAt) {
        throw new BadRequestException('Reset code has expired');
      }

      // 3. Verify user existence and ACTIVE status
      const user = await manager.findOne(User, {
        where: { email: normalizedEmail },
      });

      if (!user || user.status !== UserStatus.ACTIVE) {
        throw new BadRequestException('User account is not active or does not exist');
      }

      // 4. Hash new password with bcrypt 10 rounds
      const newPasswordHash = await bcrypt.hash(dto.newPassword, 10);

      // 5. Update user password
      await manager.update(User, { id: user.id }, { passwordHash: newPasswordHash });

      // 6. Invalidate current reset record and revoke all remaining unused reset records for this email
      await manager.update(
        PasswordReset,
        { email: normalizedEmail, isUsed: false },
        { isUsed: true },
      );

      return {
        statusCode: 200,
        message: 'Password has been reset successfully. You can now login with your new password.',
      };
    });
  }

  /**
   * Change password for authenticated user.
   */
  async changePassword(userId: string, currentPass: string, newPass: string) {
    if (!currentPass || !newPass) {
      throw new BadRequestException('Vui lòng nhập mật khẩu hiện tại và mật khẩu mới');
    }
    if (newPass.length < 6) {
      throw new BadRequestException('Mật khẩu mới phải có ít nhất 6 ký tự');
    }
    if (currentPass === newPass) {
      throw new BadRequestException('Mật khẩu mới không được trùng với mật khẩu hiện tại');
    }

    const user = await this.userRepository
      .createQueryBuilder('user')
      .addSelect('user.passwordHash')
      .where('user.id = :id', { id: userId })
      .getOne();

    if (!user) {
      throw new BadRequestException('Người dùng không tồn tại');
    }

    const isMatch = await bcrypt.compare(currentPass, user.passwordHash);
    if (!isMatch) {
      throw new BadRequestException('Mật khẩu hiện tại không chính xác');
    }

    const newPasswordHash = await bcrypt.hash(newPass, 10);
    await this.userRepository.update({ id: user.id }, { passwordHash: newPasswordHash });

    return {
      success: true,
      message: 'Đổi mật khẩu thành công',
    };
  }
}
