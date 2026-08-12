import { prisma } from "../infra/database/prisma.js";
import { HttpError } from "../errors/http-error.js";

export async function pickInspector(companyId: number): Promise<number> {
  const candidates = await prisma.user.findMany({
    where: {
      companyId,
      role: { permissions: { some: { action: "visits:perform" } } },
    },
    select: {
      id: true,
      _count: {
        select: {
          visitsAsInspector: {
            where: { status: { in: ["NOT_STARTED", "ONGOING"] } },
          },
        },
      },
    },
  });

  if (candidates.length === 0) {
    throw new HttpError(422, "No inspector available in this company.");
  }

  candidates.sort((a, b) => {
    const diff = a._count.visitsAsInspector - b._count.visitsAsInspector;
    return diff !== 0 ? diff : a.id - b.id;
  });

  return candidates[0]!.id;
}
