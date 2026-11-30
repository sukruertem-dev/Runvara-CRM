import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { SearchQuery, type z } from '@flexa/contracts';
import { TenantGuard } from '../../common/guards';
import { CurrentTenant, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { SearchService } from './search.service';

@Controller('v1/search')
@UseGuards(TenantGuard)
export class SearchController {
  constructor(private readonly svc: SearchService) {}

  @Get()
  search(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(SearchQuery)) q: z.infer<typeof SearchQuery>) {
    return this.svc.search(t, q);
  }
}
