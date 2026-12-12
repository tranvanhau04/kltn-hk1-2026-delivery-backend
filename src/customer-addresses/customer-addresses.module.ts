import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CustomerAddress } from '../entities/customer-address.entity';
import { User } from '../entities/user.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { CustomerAddressesController } from './customer-addresses.controller';
import { CustomerAddressesService } from './customer-addresses.service';

@Module({
  imports: [TypeOrmModule.forFeature([CustomerAddress, User])],
  controllers: [CustomerAddressesController],
  providers: [CustomerAddressesService, GeocodingService],
  exports: [CustomerAddressesService],
})
export class CustomerAddressesModule {}
