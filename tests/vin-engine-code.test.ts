import { describe, expect, it } from 'vitest';
import {
  getVinEngineDigit,
  getVinEnginePosition,
  isValidVin,
  normalizeVinMake,
} from '../src/server/vinEngineCode';

describe('isValidVin', () => {
  it('acepta 17 caracteres sin I, O ni Q', () => {
    expect(isValidVin('1FTRX12W06NA00000')).toBe(true);
    expect(isValidVin(' 1ftrx12w06na00000 ')).toBe(true);
  });

  it('rechaza longitudes incorrectas o letras prohibidas', () => {
    expect(isValidVin('1FTRX12W06NA0000')).toBe(false);
    expect(isValidVin('1FTRX12W06NA000001')).toBe(false);
    expect(isValidVin('1FTRX12W06NA0000I')).toBe(false);
    expect(isValidVin('1FTRX12W06NA0000O')).toBe(false);
    expect(isValidVin('1FTRX12W06NA0000Q')).toBe(false);
  });
});

describe('normalizeVinMake', () => {
  it('normaliza mayúsculas, espacios y guiones', () => {
    expect(normalizeVinMake(' CHEVROLET ')).toBe('chevrolet');
    expect(normalizeVinMake('Mercedes-Benz')).toBe('mercedesbenz');
  });
});

describe('getVinEnginePosition', () => {
  it('asigna la posición por familia de fabricante', () => {
    expect(getVinEnginePosition('Chevrolet')).toEqual({ position: 8, family: 'GM' });
    expect(getVinEnginePosition('Gmc')).toEqual({ position: 8, family: 'GM' });
    expect(getVinEnginePosition('Ford')).toEqual({ position: 8, family: 'Ford' });
    expect(getVinEnginePosition('Dodge')).toEqual({ position: 8, family: 'Stellantis' });
    expect(getVinEnginePosition('RAM')).toEqual({ position: 8, family: 'Stellantis' });
    expect(getVinEnginePosition('Hyundai')).toEqual({ position: 8, family: 'Hyundai/Kia' });
    expect(getVinEnginePosition('Kia')).toEqual({ position: 8, family: 'Hyundai/Kia' });
    expect(getVinEnginePosition('Honda')).toEqual({ position: 6, family: 'Honda/Acura' });
    expect(getVinEnginePosition('Toyota')).toEqual({ position: 5, family: 'Toyota/Lexus' });
    expect(getVinEnginePosition('Nissan')).toEqual({ position: 4, family: 'Nissan/Infiniti' });
  });

  it('devuelve null para marcas sin esquema verificado', () => {
    expect(getVinEnginePosition('Mazda')).toBeNull();
    expect(getVinEnginePosition('')).toBeNull();
  });
});

describe('getVinEngineDigit', () => {
  it('extrae el dígito en la posición de cada familia', () => {
    expect(getVinEngineDigit('1GCEK19T43E123456', 'Chevrolet')).toEqual({ digit: 'T', position: 8, family: 'GM' });
    expect(getVinEngineDigit('1FTRX12W06NA00000', 'Ford')).toEqual({ digit: 'W', position: 8, family: 'Ford' });
    expect(getVinEngineDigit('1D7HA18N53J123456', 'Dodge')).toEqual({ digit: 'N', position: 8, family: 'Stellantis' });
    expect(getVinEngineDigit('5NPET46C88H123456', 'Hyundai')).toEqual({ digit: 'C', position: 8, family: 'Hyundai/Kia' });
    expect(getVinEngineDigit('5FNRL38708B123456', 'Honda')).toEqual({ digit: '3', position: 6, family: 'Honda/Acura' });
    expect(getVinEngineDigit('4T1BB46KX8U123456', 'Toyota')).toEqual({ digit: 'B', position: 5, family: 'Toyota/Lexus' });
    expect(getVinEngineDigit('1N4AL3AP8DC123456', 'Nissan')).toEqual({ digit: 'A', position: 4, family: 'Nissan/Infiniti' });
  });

  it('normaliza el VIN en minúsculas', () => {
    expect(getVinEngineDigit('1ftrx12w06na00000', 'ford')?.digit).toBe('W');
  });

  it('devuelve null con VIN inválido o marca sin esquema', () => {
    expect(getVinEngineDigit('1FTRX12W06NA0000', 'Ford')).toBeNull();
    expect(getVinEngineDigit('1FTRX12W06NA00000', 'Mazda')).toBeNull();
  });
});
