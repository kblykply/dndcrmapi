import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AgencyEntryController } from './agency-entry.controller';
import { AgencyEntryService } from './agency-entry.service';

@Module({
  imports: [PrismaModule],
  controllers: [AgencyEntryController],
  providers: [AgencyEntryService],
})
export class AgencyEntryModule {}
