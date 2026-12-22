import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EtaModelSnapshot } from '../entities/eta-model-snapshot.entity';
import { Stop } from '../entities/stop.entity';
import { Route } from '../entities/route.entity';
import { Driver } from '../entities/driver.entity';
import { EtaController } from './eta.controller';
import { EtaService } from './eta.service';

@Module({
  imports: [TypeOrmModule.forFeature([EtaModelSnapshot, Stop, Route, Driver])],
  controllers: [EtaController],
  providers: [EtaService],
  exports: [EtaService],
})
export class EtaModule {}
