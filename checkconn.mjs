import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
const conns = await prisma.brokerConnection.findMany({
  select: { userId: true, status: true, connectedAt: true, updatedAt: true }
});
console.log(JSON.stringify(conns, null, 2));
await prisma.$disconnect();
