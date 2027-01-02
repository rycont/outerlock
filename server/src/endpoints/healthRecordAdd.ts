import * as valibot from 'valibot'
import { auth, base, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { healthRecords } from '../schema.ts'

const maybe = <Schema extends valibot.GenericSchema>(schema: Schema) =>
    valibot.optional(schema, undefined)

/** PUT /health-record: record one meal or one drink. */
export const healthRecordAdd = base
    .route({
        method: 'PUT',
        path: '/health-record',
        summary: 'Record a meal or a drink',
        description:
            'Stores what he ate or drank. The phone reads these rows and writes the ones Health Connect does not have yet. An id supplied here makes a retried call land once.',
    })
    .use(auth)
    .input(
        valibot.strictObject({
            id: valibot.pipe(
                valibot.string(),
                valibot.description(
                    'Caller-supplied id. Sending the same id twice stores one row.',
                ),
            ),
            kind: valibot.pipe(
                valibot.picklist(['nutrition', 'alcohol']),
                valibot.description('What kind of record this is.'),
            ),
            at: valibot.pipe(
                valibot.number(),
                valibot.integer(),
                valibot.description('When it started, epoch milliseconds.'),
            ),
            until: maybe(
                valibot.pipe(
                    valibot.number(),
                    valibot.integer(),
                    valibot.description(
                        'When it ended, epoch milliseconds. Required for nutrition.',
                    ),
                ),
            ),
            label: valibot.pipe(
                valibot.string(),
                valibot.minLength(1),
                valibot.maxLength(200),
                valibot.description('The dish or the drink, in his words.'),
            ),
            meal: maybe(
                valibot.pipe(
                    valibot.picklist(['breakfast', 'lunch', 'dinner', 'snack']),
                    valibot.description(
                        'Nutrition only. Health Connect needs one, so nutrition without it is refused.',
                    ),
                ),
            ),
            kcal: maybe(
                valibot.pipe(
                    valibot.number(),
                    valibot.minValue(0),
                    valibot.maxValue(20000),
                    valibot.description(
                        'Nutrition only: energy in kilocalories.',
                    ),
                ),
            ),
            sugarGrams: maybe(
                valibot.pipe(
                    valibot.number(),
                    valibot.minValue(0),
                    valibot.description('Nutrition only: sugar in grams.'),
                ),
            ),
            beverage: maybe(
                valibot.pipe(
                    valibot.string(),
                    valibot.maxLength(32),
                    valibot.description(
                        'Alcohol only: beer, soju, sake, wine, whiskey, vodka, gin, rum, tequila, cocktail. Anything else is stored as other.',
                    ),
                ),
            ),
            alcoholGrams: maybe(
                valibot.pipe(
                    valibot.number(),
                    valibot.minValue(0),
                    valibot.description(
                        'Alcohol only: pure alcohol in grams. Required for alcohol.',
                    ),
                ),
            ),
            drinks: maybe(
                valibot.pipe(
                    valibot.number(),
                    valibot.minValue(0),
                    valibot.description(
                        'Alcohol only: standard drinks, if he counted them.',
                    ),
                ),
            ),
            note: maybe(valibot.pipe(valibot.string(), valibot.maxLength(500))),
        }),
    )
    .output(
        valibot.object({
            id: valibot.string(),
            kind: valibot.string(),
            at: valibot.number(),
        }),
    )
    .handler(async ({ input, context }) => {
        if (input.kind === 'nutrition') {
            // Health Connect refuses a nutrition record without these, so a row
            // that could never be written is refused here instead.
            const until = input.until ?? Number.NaN
            if (
                Number.isNaN(until) ||
                input.meal === undefined ||
                until < input.at
            )
                refuse(
                    'BAD_REQUEST',
                    'nutrition needs until and meal, and until must follow at',
                )
        }
        if (input.kind === 'alcohol' && input.alcoholGrams === undefined)
            refuse('BAD_REQUEST', 'alcohol needs alcoholGrams')
        await db(context.env)
            .insert(healthRecords)
            .values({
                id: input.id,
                kind: input.kind,
                at: input.at,
                until: input.until ?? null,
                label: input.label,
                meal: input.meal ?? null,
                kcal: input.kcal ?? null,
                sugarGrams: input.sugarGrams ?? null,
                beverage: input.beverage ?? null,
                alcoholGrams: input.alcoholGrams ?? null,
                drinks: input.drinks ?? null,
                note: input.note ?? null,
                createdAt: Date.now(),
            })
            .onConflictDoNothing()
        return { id: input.id, kind: input.kind, at: input.at }
    })
