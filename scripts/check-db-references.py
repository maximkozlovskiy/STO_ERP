#!/usr/bin/env python3
"""Гейт цілісності посилань: кожне поле-посилання у схемі Prisma має зовнішній ключ.

Навіщо. Аудит 2026-12-03: soft delete прибирає фізичне видалення, але посилання на неіснуючий
рядок база ловить ЛИШЕ зовнішнім ключем. 79 полів `…Id` жили без FK, і в dev-базі набралось
понад три тисячі посилань у нікуди (`calendar_slots.employeeId`, `price_history.batchId`,
`supplier_offers.matchedGoodId`…) — сирий `DELETE` в інтеграційних спеках їх лишав, база мовчала.
Правило власника: «цілісність тримає база» (CLAUDE.md, «База даних»).

Що перевіряє. У кожній моделі `packages/database/prisma/schema/*.prisma` скалярне поле типу String,
назва якого закінчується на `Id` АБО яке має `@db.Uuid` (поля автора `createdBy`, `paidBy`… — блок 2,
рев'ю 2026-12-03: назва без `Id` ховала їх від гейта), крім `@id`, має бути:
  • у `@relation(fields: [...])` тієї ж моделі (тоді Prisma створює FK), або
  • позначене в тому ж рядку коментарем `// no-fk: <причина>` — поліморфне посилання
    (`documentId` + `documentType`), зовнішній id провайдера, журнал, свідомий знімок.

Вихід: 0 — усе зв'язане або позначене; 1 — перелік порушень у stdout.
`--self-test` — перевірка самого гейта на вбудованих прикладах.
"""
import glob
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA_GLOB = os.path.join(ROOT, "packages", "database", "prisma", "schema", "*.prisma")

MODEL_RE = re.compile(r"^model\s+(\w+)\s*\{(.*?)^\}", re.S | re.M)
FIELD_RE = re.compile(r"^\s*(\w+)\s+String\??(?:\s|$)")
RELATION_FIELDS_RE = re.compile(r"@relation\([^)]*fields:\s*\[([^\]]*)\]")
NO_FK_RE = re.compile(r"//\s*no-fk:\s*(\S.*)$")


CHECKED = [0]  # скільки полів-посилань перевірено — для підсумку «N passed (N)» (verdict.sh)


def violations(source, filename="<schema>"):
    """Повертає список рядків «файл: Модель.поле — причина» для полів без FK і без позначки."""
    out = []
    for m in MODEL_RE.finditer(source):
        model, body = m.group(1), m.group(2)
        related = set()
        for rel in RELATION_FIELDS_RE.finditer(body):
            related.update(f.strip() for f in rel.group(1).split(",") if f.strip())
        for line in body.split("\n"):
            fm = FIELD_RE.match(line)
            if not fm:
                continue
            field = fm.group(1)
            code = line.split("//")[0]
            if not (field.endswith("Id") or "@db.Uuid" in code) or "@id" in code:
                continue
            CHECKED[0] += 1
            if field in related:
                continue
            nm = NO_FK_RE.search(line)
            if nm and nm.group(1).strip():
                continue
            out.append(f"{os.path.basename(filename)}: {model}.{field} — немає @relation і немає `// no-fk: <причина>`")
    return out


def self_test():
    sample = """
model A {
  id        String  @id @db.Uuid
  orgId     String  @db.Uuid
  bId       String  @db.Uuid
  cId       String? @db.Uuid // no-fk: поліморфне (cType)
  dId       String? @db.Uuid // просто коментар
  eId       String? @db.Uuid // no-fk:
  fId       String?
  gIdx      Int
  createdBy String? @db.Uuid
  paidBy    String? @db.Uuid
  hId       String? @unique @db.Uuid
  tagIds    String[] @db.Uuid
  note      String?
  b B @relation(fields: [bId], references: [id])
  paid Employee? @relation("APaidBy", fields: [paidBy], references: [id])
}
model B {
  id   String @id @db.Uuid
  aId  String @db.Uuid
  x    String
  a    A      @relation("AB", fields: [aId], references: [id], onDelete: Restrict)
}
"""
    got = sorted(v.split(": ", 1)[1].split(" —")[0] for v in violations(sample))
    # hId: @unique не робить поле «не посиланням» (1:1 теж потребує FK).
    # tagIds: масив — FK у Postgres неможливий, гейт його свідомо не бачить.
    want = ["A.createdBy", "A.dId", "A.eId", "A.fId", "A.hId", "A.orgId"]
    if got != want:
        print(f"SELF-TEST FAIL: очікувано {want}, отримано {got}")
        return 1
    print("self-test OK")
    return 0


def main():
    if "--self-test" in sys.argv:
        return self_test()
    files = sorted(glob.glob(SCHEMA_GLOB))
    if not files:
        print(f"Схеми не знайдено: {SCHEMA_GLOB}")
        return 1
    found = []
    for f in files:
        with open(f, encoding="utf-8") as fh:
            found.extend(violations(fh.read(), f))
    if found:
        print("Поля-посилання без зовнішнього ключа (правило «цілісність тримає база»):")
        for v in found:
            print(f"  {v}")
        print(f"Разом: {len(found)}. Додайте @relation (onDelete: Restrict | SetNull) або `// no-fk: <причина>`.")
        return 1
    n = CHECKED[0]
    print("✅ FK: кожне поле-посилання має FK або позначку no-fk з причиною")
    print(f"{n} passed ({n})")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
