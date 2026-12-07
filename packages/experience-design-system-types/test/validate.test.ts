import { describe, it, expect } from 'vitest';
import { Ajv } from 'ajv';
import { cdfJsonSchema } from '../src/cdf/schema.js';
import { validateCDF, CDF_SCHEMA_URL } from '../src/cdf/index.js';
import { containsCDFDefinitionType, normalizeCDFBooleanChoices, type CDFFieldDefinition } from '../src/index.js';

function minimalCDFDocument() {
  return {
    $schema: CDF_SCHEMA_URL,
    Button: {
      $type: 'component' as const,
      $properties: {
        label: { $type: 'string' as const, $category: 'content' as const },
      },
    },
    color: {
      brand: {
        primary: { $type: 'color' as const, $value: '#000000' },
      },
    },
  };
}

describe('validateCDF', () => {
  it('accepts a merged document containing both a component and a token', () => {
    const result = validateCDF(minimalCDFDocument());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.components).toHaveLength(1);
    expect(result.components[0].key).toBe('Button');
    expect(result.tokens).toHaveLength(1);
    expect(result.tokens[0].path).toBe('color.brand.primary');
    expect(result.tokens[0].entry.$value).toBe('#000000');
  });

  it('names the field that makes a component definition invalid', () => {
    const result = validateCDF({
      $schema: CDF_SCHEMA_URL,
      Button: {
        $type: 'component',
        $properties: {
          type: { $type: 'string', $category: 'design', $values: ['primary', 'dashed'], $default: 'null' },
        },
      },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      { path: '/Button/$properties/type/$default', message: 'Value outside declared domain' },
    ]);
  });

  it('accepts a document with only components', () => {
    const result = validateCDF({
      $schema: CDF_SCHEMA_URL,
      Button: { $type: 'component', $properties: {} },
    });
    expect(result.valid).toBe(true);
    expect(result.components).toHaveLength(1);
    expect(result.tokens).toHaveLength(0);
  });

  it('does not treat inherited object members as properties that own a slot source input', () => {
    const sourceInput = {
      schemaVersion: 1,
      componentId: 'Button',
      componentDeclarationId: 'Button',
      rootSymbolId: 'Button',
      inputName: 'constructor',
      inputPath: ['constructor'],
    };
    const result = validateCDF({
      $schema: CDF_SCHEMA_URL,
      Button: { $type: 'component', $properties: {}, $slots: { constructor: { $sourceInput: sourceInput } } },
    });
    expect(result.errors).toEqual([]);
  });

  it('accepts a document with only tokens', () => {
    const result = validateCDF({
      $schema: CDF_SCHEMA_URL,
      spacing: { small: { $type: 'dimension', $value: '4px' } },
    });
    expect(result.valid).toBe(true);
    expect(result.components).toHaveLength(0);
    expect(result.tokens).toHaveLength(1);
  });

  // The API rejects a token property with no kind, so it must not get as far as the push: a definition that has one
  // without a kind is invalid, and the error says which property it is.
  it('rejects a token property without a $token.kind and says which property', () => {
    const document = (prop: Record<string, unknown>) => ({
      $schema: CDF_SCHEMA_URL,
      Button: { $type: 'component', $properties: { color: prop } },
    });

    const missing = validateCDF(document({ $type: 'token', $category: 'design' }));
    const empty = validateCDF(document({ $type: 'token', $category: 'design', '$token.kind': '' }));
    const named = validateCDF(document({ $type: 'token', $category: 'design', '$token.kind': 'color' }));

    expect(missing.valid).toBe(false);
    // One error, about that property. Ajv lists the errors of every branch of the schema's oneOf when an entry is
    // invalid, which came to well over a hundred lines for this one missing field.
    expect(missing.errors).toEqual([
      expect.objectContaining({
        path: '/Button/$properties/color',
        message: expect.stringContaining('$token.kind'),
      }),
    ]);
    expect(empty.valid).toBe(false);
    expect(named.valid).toBe(true);
  });

  it('rejects a file without $schema', () => {
    const result = validateCDF({
      Button: { $type: 'component', $properties: {} },
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('rejects a stale/unknown schema URL', () => {
    const result = validateCDF({
      $schema: 'https://contentful.com/schemas/cdf/v1',
      Button: { $type: 'component', $properties: {} },
    });
    expect(result.valid).toBe(false);
    expect(result.errors[0].expected).toContain(CDF_SCHEMA_URL);
  });

  it('rejects a token with an unknown $type', () => {
    const result = validateCDF({
      $schema: CDF_SCHEMA_URL,
      spacing: { small: { $type: 'not-a-real-type', $value: '4px' } },
    });
    expect(result.valid).toBe(false);
  });
});

describe('exported CDF JSON Schema token properties', () => {
  const validate = new Ajv({ strict: false }).compile(cdfJsonSchema);
  it.each([
    { kind: undefined, valid: false },
    { kind: '', valid: false },
    { kind: 'color', valid: true },
  ])('checks token kind $kind at the property boundary', ({ kind, valid }) => {
    const doc = {
      $schema: CDF_SCHEMA_URL,
      Button: {
        $type: 'component',
        $properties: {
          tone: {
            $type: 'token',
            $category: 'design',
            ...(kind === undefined ? {} : { '$token.kind': kind }),
          },
        },
      },
    };
    expect(validate(doc)).toBe(valid);
  });
  it('accepts ordinary properties without token metadata', () => {
    expect(validate(minimalCDFDocument())).toBe(true);
  });
});

describe('recursive CDF definition helpers', () => {
  const nested = (depth: number): CDFFieldDefinition => {
    let definition: CDFFieldDefinition = { $type: 'boolean', $values: [true, false] };
    for (let index = 0; index < depth; index++) definition = { $type: 'array', $items: definition };
    return definition;
  };

  it('walk definitions within the validation depth', () => {
    const definition = nested(10);
    expect(containsCDFDefinitionType(definition, 'boolean')).toBe(true);
    normalizeCDFBooleanChoices(definition);
    expect(containsCDFDefinitionType(definition, 'record')).toBe(false);
  });

  it('refuse definitions nested beyond the validation depth instead of exhausting the stack', () => {
    expect(() => containsCDFDefinitionType(nested(100), 'record')).toThrow('maximum nesting depth');
    expect(() => normalizeCDFBooleanChoices(nested(100))).toThrow('maximum nesting depth');
  });
});
