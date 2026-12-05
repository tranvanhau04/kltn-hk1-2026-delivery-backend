import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { CustomerAddress, CustomerAddressType } from '../entities/customer-address.entity';
import { User } from '../entities/user.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { CreateCustomerAddressDto } from './dto/create-customer-address.dto';
import { UpdateCustomerAddressDto } from './dto/update-customer-address.dto';

export interface CustomerAddressResponse {
  id: string;
  customerId: string;
  label: string;
  contactName: string;
  contactPhone: string;
  addressLine: string;
  ward: string | null;
  district: string | null;
  city: string | null;
  latitude: number;
  longitude: number;
  type: CustomerAddressType;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class CustomerAddressesService {
  constructor(
    @InjectRepository(CustomerAddress)
    private readonly addressRepo: Repository<CustomerAddress>,
    private readonly geocodingService: GeocodingService,
    private readonly dataSource: DataSource,
  ) {}

  private normalizePhone(raw: string): string {
    const cleaned = raw.replace(/[\s.-]/g, '').trim();
    if (cleaned.startsWith('+84')) {
      return `0${cleaned.slice(3)}`;
    }
    return cleaned;
  }

  private buildFullAddress(parts: {
    addressLine: string;
    ward?: string | null;
    district?: string | null;
    city?: string | null;
  }): string {
    return [parts.addressLine, parts.ward, parts.district, parts.city]
      .filter((p): p is string => Boolean(p && p.trim()))
      .join(', ');
  }

  private toResponse(entity: CustomerAddress): CustomerAddressResponse {
    return {
      id: entity.id,
      customerId: entity.customerId,
      label: entity.label,
      contactName: entity.contactName,
      contactPhone: entity.contactPhone,
      addressLine: entity.addressLine,
      ward: entity.ward ?? null,
      district: entity.district ?? null,
      city: entity.city ?? null,
      latitude: Number(entity.latitude),
      longitude: Number(entity.longitude),
      type: entity.type,
      isDefault: Boolean(entity.isDefault),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  /**
   * Resolve coordinates strictly:
   * - If client supplies both lat & lng (not 0,0), validate and accept them.
   * - If client supplies only one of lat/lng, throw 400.
   * - Otherwise geocode via Nominatim and REJECT with 422 if isGeocoded === false
   *   (NEVER silently accept fallback depot coordinates as valid geocoding!).
   */
  private async resolveCoordinates(
    fullAddress: string,
    lat?: number,
    lng?: number,
  ): Promise<{ latitude: number; longitude: number }> {
    const hasLat = lat !== undefined && lat !== null;
    const hasLng = lng !== undefined && lng !== null;

    if (hasLat !== hasLng) {
      throw new BadRequestException(
        'Vui lòng cung cấp đầy đủ cả vĩ độ (latitude) và kinh độ (longitude)',
      );
    }

    if (hasLat && hasLng) {
      const numLat = Number(lat);
      const numLng = Number(lng);
      if (
        Number.isNaN(numLat) ||
        Number.isNaN(numLng) ||
        numLat < -90 ||
        numLat > 90 ||
        numLng < -180 ||
        numLng > 180 ||
        (numLat === 0 && numLng === 0)
      ) {
        throw new BadRequestException('Tọa độ (latitude, longitude) không hợp lệ');
      }
      return { latitude: numLat, longitude: numLng };
    }

    const geo = await this.geocodingService.geocodeAddress(fullAddress, 0, 0);
    if (!geo.isGeocoded) {
      throw new UnprocessableEntityException({
        code: 'GEOCODING_FAILED',
        message:
          'Không thể xác định tọa độ chính xác từ địa chỉ này. Vui lòng nhập địa chỉ rõ hơn hoặc ghim vị trí trên bản đồ.',
      });
    }

    return {
      latitude: geo.latitude,
      longitude: geo.longitude,
    };
  }

  async findAll(
    customerId: string,
    type?: CustomerAddressType,
  ): Promise<CustomerAddressResponse[]> {
    const qb = this.addressRepo
      .createQueryBuilder('addr')
      .where('addr.customer_id = :customerId', { customerId })
      .andWhere('addr.deleted_at IS NULL');

    if (type) {
      qb.andWhere('(addr.type = :type OR addr.type = :both)', {
        type,
        both: CustomerAddressType.BOTH,
      });
    }

    qb.orderBy('addr.isDefault', 'DESC').addOrderBy('addr.updatedAt', 'DESC');

    const rows = await qb.getMany();
    return rows.map((row) => this.toResponse(row));
  }

  async findOne(customerId: string, id: string): Promise<CustomerAddressResponse> {
    const address = await this.addressRepo.findOne({
      where: { id, customerId, deletedAt: IsNull() },
    });
    if (!address) {
      throw new NotFoundException('Không tìm thấy địa chỉ');
    }
    return this.toResponse(address);
  }

  async create(
    customerId: string,
    dto: CreateCustomerAddressDto,
  ): Promise<CustomerAddressResponse> {
    const fullAddress = this.buildFullAddress({
      addressLine: dto.addressLine,
      ward: dto.ward,
      district: dto.district,
      city: dto.city,
    });

    const coords = await this.resolveCoordinates(fullAddress, dto.latitude, dto.longitude);

    const saved = await this.dataSource.transaction(async (manager) => {
      // Canonical lock order: lock customer's User row to serialize default address mutations
      const customer = await manager
        .getRepository(User)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :customerId', { customerId })
        .getOne();

      if (!customer) {
        throw new NotFoundException('Tài khoản khách hàng không tồn tại');
      }

      const activeCount = await manager.getRepository(CustomerAddress).count({
        where: { customerId, deletedAt: IsNull() },
      });

      const shouldBeDefault = dto.isDefault === true || activeCount === 0;

      if (shouldBeDefault) {
        await manager
          .getRepository(CustomerAddress)
          .createQueryBuilder()
          .update(CustomerAddress)
          .set({
            isDefault: false,
            activeDefaultCustomerId: null,
            updatedAt: new Date(),
          })
          .where('customer_id = :customerId', { customerId })
          .andWhere('is_default = :isDefault', { isDefault: true })
          .andWhere('deleted_at IS NULL')
          .execute();
      }

      const entity = manager.getRepository(CustomerAddress).create({
        id: crypto.randomUUID(),
        customerId,
        label: dto.label.trim(),
        contactName: dto.contactName.trim(),
        contactPhone: this.normalizePhone(dto.contactPhone),
        addressLine: dto.addressLine.trim(),
        ward: dto.ward ?? null,
        district: dto.district ?? null,
        city: dto.city ?? null,
        latitude: coords.latitude,
        longitude: coords.longitude,
        type: dto.type ?? CustomerAddressType.BOTH,
        isDefault: shouldBeDefault,
        activeDefaultCustomerId: shouldBeDefault ? customerId : null,
        deletedAt: null,
      });

      return manager.getRepository(CustomerAddress).save(entity);
    });

    return this.toResponse(saved);
  }

  async update(
    customerId: string,
    id: string,
    dto: UpdateCustomerAddressDto,
  ): Promise<CustomerAddressResponse> {
    // Preliminary read outside lock to resolve geocoding before holding DB lock
    const existingPrecheck = await this.addressRepo.findOne({
      where: { id, customerId, deletedAt: IsNull() },
    });
    if (!existingPrecheck) {
      throw new NotFoundException('Không tìm thấy địa chỉ');
    }

    const addressTextChanged =
      dto.addressLine !== undefined ||
      dto.ward !== undefined ||
      dto.district !== undefined ||
      dto.city !== undefined;
    const coordsProvided = dto.latitude !== undefined || dto.longitude !== undefined;

    let resolvedCoords: { latitude: number; longitude: number } | null = null;
    if (coordsProvided || addressTextChanged) {
      const fullAddress = this.buildFullAddress({
        addressLine: dto.addressLine ?? existingPrecheck.addressLine,
        ward: dto.ward !== undefined ? dto.ward : existingPrecheck.ward,
        district: dto.district !== undefined ? dto.district : existingPrecheck.district,
        city: dto.city !== undefined ? dto.city : existingPrecheck.city,
      });
      resolvedCoords = await this.resolveCoordinates(fullAddress, dto.latitude, dto.longitude);
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      await manager
        .getRepository(User)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :customerId', { customerId })
        .getOne();

      const addrRepo = manager.getRepository(CustomerAddress);
      const address = await addrRepo.findOne({
        where: { id, customerId, deletedAt: IsNull() },
      });
      if (!address) {
        throw new NotFoundException('Không tìm thấy địa chỉ');
      }

      if (dto.label !== undefined) address.label = dto.label.trim();
      if (dto.contactName !== undefined) address.contactName = dto.contactName.trim();
      if (dto.contactPhone !== undefined) {
        address.contactPhone = this.normalizePhone(dto.contactPhone);
      }
      if (dto.addressLine !== undefined) address.addressLine = dto.addressLine.trim();
      if (dto.ward !== undefined) address.ward = dto.ward;
      if (dto.district !== undefined) address.district = dto.district;
      if (dto.city !== undefined) address.city = dto.city;
      if (dto.type !== undefined) address.type = dto.type;

      if (resolvedCoords) {
        address.latitude = resolvedCoords.latitude;
        address.longitude = resolvedCoords.longitude;
      }

      if (dto.isDefault === true && !address.isDefault) {
        await addrRepo
          .createQueryBuilder()
          .update(CustomerAddress)
          .set({
            isDefault: false,
            activeDefaultCustomerId: null,
            updatedAt: new Date(),
          })
          .where('customer_id = :customerId', { customerId })
          .andWhere('is_default = :isDefault', { isDefault: true })
          .andWhere('deleted_at IS NULL')
          .execute();

        address.isDefault = true;
        address.activeDefaultCustomerId = customerId;
      } else if (dto.isDefault === false && address.isDefault) {
        address.isDefault = false;
        address.activeDefaultCustomerId = null;
      }

      address.updatedAt = new Date();
      return addrRepo.save(address);
    });

    return this.toResponse(saved);
  }

  async setDefault(customerId: string, id: string): Promise<CustomerAddressResponse> {
    const saved = await this.dataSource.transaction(async (manager) => {
      await manager
        .getRepository(User)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :customerId', { customerId })
        .getOne();

      const addrRepo = manager.getRepository(CustomerAddress);
      const target = await addrRepo.findOne({
        where: { id, customerId, deletedAt: IsNull() },
      });
      if (!target) {
        throw new NotFoundException('Không tìm thấy địa chỉ');
      }

      if (target.isDefault) {
        return target;
      }

      await addrRepo
        .createQueryBuilder()
        .update(CustomerAddress)
        .set({
          isDefault: false,
          activeDefaultCustomerId: null,
          updatedAt: new Date(),
        })
        .where('customer_id = :customerId', { customerId })
        .andWhere('is_default = :isDefault', { isDefault: true })
        .andWhere('deleted_at IS NULL')
        .execute();

      target.isDefault = true;
      target.activeDefaultCustomerId = customerId;
      target.updatedAt = new Date();
      return addrRepo.save(target);
    });

    return this.toResponse(saved);
  }

  /**
   * Soft-delete address to preserve historical data integrity.
   * If the deleted address was the default, promotes the most recently updated remaining active address.
   */
  async remove(customerId: string, id: string): Promise<{ success: true; id: string }> {
    await this.dataSource.transaction(async (manager) => {
      await manager
        .getRepository(User)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :customerId', { customerId })
        .getOne();

      const addrRepo = manager.getRepository(CustomerAddress);
      const target = await addrRepo.findOne({
        where: { id, customerId, deletedAt: IsNull() },
      });
      if (!target) {
        throw new NotFoundException('Không tìm thấy địa chỉ');
      }

      const wasDefault = Boolean(target.isDefault);
      target.isDefault = false;
      target.activeDefaultCustomerId = null;
      target.deletedAt = new Date();
      target.updatedAt = new Date();
      await addrRepo.save(target);

      if (wasDefault) {
        const nextDefault = await addrRepo.findOne({
          where: { customerId, deletedAt: IsNull() },
          order: { updatedAt: 'DESC', createdAt: 'DESC' },
        });
        if (nextDefault) {
          nextDefault.isDefault = true;
          nextDefault.activeDefaultCustomerId = customerId;
          nextDefault.updatedAt = new Date();
          await addrRepo.save(nextDefault);
        }
      }
    });

    return { success: true, id };
  }
}
