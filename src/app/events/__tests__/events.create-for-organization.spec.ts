/**
 * Admin cria evento em nome de uma organização: usa a organização informada (não o
 * vínculo do admin), sem criar acesso de colaborador, e recusa org inexistente/inativa.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventsService } from '../events.service';

describe('EventsService.createForOrganization', () => {
  const build = (organization: { id: string; isActive: boolean } | null, duplicated = false) => {
    const event = { id: 'evt-1', name: 'E', slug: 'e-evt1', status: 'DRAFT', organization: { members: [] } };
    const writeClient: any = {
      organization: { findUnique: jest.fn().mockResolvedValue(organization) },
      organizationMember: { findMany: jest.fn() },
      organizationMemberEventAccess: { upsert: jest.fn() },
      event: {
        findFirst: jest.fn().mockResolvedValue(duplicated ? { id: 'outro' } : null),
        create: jest.fn().mockResolvedValue(event),
        update: jest.fn().mockResolvedValue(event),
      },
      eventTopic: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const prisma: any = { getWriteClient: () => writeClient, getReadClient: () => ({}) };
    const organizationsService: any = { recordOrganizationAuditLog: jest.fn().mockResolvedValue(undefined) };
    const service = new EventsService(
      prisma, {} as any, organizationsService, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'generateEventSlug').mockResolvedValue('e-evt1');
    jest.spyOn(service as any, 'ensureDefaultDescriptionTopic').mockResolvedValue(undefined);
    return { service, writeClient, organizationsService };
  };

  const dto: any = {
    name: 'Minha Corrida',
    eventDate: '2027-09-01T00:00:00.000Z',
    registrationStartDate: '2027-07-01T00:00:00.000Z',
    registrationEndDate: '2027-08-30T00:00:00.000Z',
  };

  it('cria na organização informada e audita o admin como autor', async () => {
    const { service, writeClient, organizationsService } = build({ id: 'org-9', isActive: true });
    const result = await service.createForOrganization('admin-1', 'org-9', dto);

    expect(result.data.event.id).toBe('evt-1');
    expect(writeClient.event.create.mock.calls[0][0].data.organizationId).toBe('org-9');
    expect(writeClient.organizationMember.findMany).not.toHaveBeenCalled();
    expect(writeClient.organizationMemberEventAccess.upsert).not.toHaveBeenCalled();
    expect(organizationsService.recordOrganizationAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-9', actorUserId: 'admin-1' }),
    );
  });

  it('recusa organização inexistente, inativa ou com nome de evento repetido', async () => {
    await expect(build(null).service.createForOrganization('a', 'org-9', dto)).rejects.toThrow(NotFoundException);
    for (const b of [build({ id: 'org-9', isActive: false }), build({ id: 'org-9', isActive: true }, true)]) {
      await expect(b.service.createForOrganization('a', 'org-9', dto)).rejects.toThrow(BadRequestException);
      expect(b.writeClient.event.create).not.toHaveBeenCalled();
    }
  });
});
