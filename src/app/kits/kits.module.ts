import { Module } from '@nestjs/common';
import { KitsService } from './kits.service';
import { KitsController } from './kits.controller';
import { PrismaModule } from '../../prisma/prisma.module';
import { CommonModule } from '../../common/common.module';

/**
 * [KIT ANTIGO — desativado em 16/12/2026] Módulo fora do ar: ninguém mais o importa, então /api/v1/kits responde 404.
 * Kit e produto são os dois `Product`: `isKit` diz qual é qual e as variações, opções e o
 * estoque ficam em ProductVariationGroup/ProductVariation. As tabelas Kit, KitItem e
 * RegistrationKitItem continuam no banco só para o histórico de inscrições antigas.
 */
@Module({
  imports: [PrismaModule, CommonModule],
  controllers: [KitsController],
  providers: [KitsService],
  exports: [KitsService],
})
export class KitsModule {}

