import { describe, expect, it } from 'vitest'
import { CLOSED_ACCOUNT, nameKey, profileKey, usableName } from '../src/platforms/linkedin/export/names'

describe('names', () => {
  describe('profileKey', () => {
    // This form is stored as the sender identity: changing it would orphan archived messages.
    it.each([
      ['the usual form', 'https://www.linkedin.com/in/jane-doe'],
      ['http', 'http://www.linkedin.com/in/jane-doe'],
      ['no scheme', 'www.linkedin.com/in/jane-doe'],
      ['no www.', 'https://linkedin.com/in/jane-doe'],
      ['neither scheme nor www.', 'linkedin.com/in/jane-doe'],
      ['a query', 'https://www.linkedin.com/in/jane-doe?trk=people&x=1'],
      ['a fragment', 'https://www.linkedin.com/in/jane-doe#about'],
      ['a fragment that holds a question mark', 'https://www.linkedin.com/in/jane-doe#about?x=1'],
      ['a trailing slash', 'https://www.linkedin.com/in/jane-doe/'],
      ['several trailing slashes', 'https://www.linkedin.com/in/jane-doe///'],
      ['a slash before the query', 'https://www.linkedin.com/in/jane-doe/?trk=people'],
      ['upper case in the path', 'https://www.linkedin.com/in/Jane-DOE'],
      ['upper case everywhere', 'HTTPS://WWW.LINKEDIN.COM/IN/JANE-DOE'],
      ['percent-encoded letters', 'https://www.linkedin.com/in/%6Aane%2Ddoe'],
      ['a percent-encoded trailing slash', 'https://www.linkedin.com/in/jane-doe%2F'],
      ['white space around it', ' \thttps://www.linkedin.com/in/jane-doe\r\n'],
    ])('gives the same stored form with %s', (_difference, address) => {
      expect(profileKey(address)).toBe('linkedin.com/in/jane-doe')
    })

    it.each([
      ['encoded, upper case hex', 'https://www.linkedin.com/in/ren%C3%A9e-roy'],
      ['encoded, lower case hex', 'https://www.linkedin.com/in/ren%c3%a9e-roy'],
      ['encoded capital letter', 'https://www.linkedin.com/in/REN%C3%89E-ROY'],
      ['encoded, decomposed', 'https://www.linkedin.com/in/rene%CC%81e-roy'],
      ['plain', 'https://www.linkedin.com/in/ren\u00e9e-roy'],
      ['plain, decomposed', 'https://www.linkedin.com/in/rene\u0301e-roy'],
    ])('stores an accented address decoded and composed: %s', (_difference, address) => {
      expect(profileKey(address)).toBe('linkedin.com/in/ren\u00e9e-roy')
    })

    it('leaves the whole address undecoded when one encoding in it is invalid', () => {
      expect(profileKey('https://www.linkedin.com/in/Ren%C3%A9e-100%/?x=1')).toBe('linkedin.com/in/ren%c3%a9e-100%')
      expect(profileKey('https://www.linkedin.com/in/ren%E9e')).toBe('linkedin.com/in/ren%e9e')
    })

    it('ignores an invalid encoding in the query, which is cut before decoding', () => {
      expect(profileKey('https://www.linkedin.com/in/ren%C3%A9e?x=%ZZ')).toBe('linkedin.com/in/ren\u00e9e')
    })

    it('keeps an encoded question mark or number sign as part of the address', () => {
      expect(profileKey('https://www.linkedin.com/in/jane%3Fdoe')).toBe('linkedin.com/in/jane?doe')
      expect(profileKey('https://www.linkedin.com/in/jane%23doe')).toBe('linkedin.com/in/jane#doe')
    })

    it('decodes once only', () => {
      expect(profileKey('https://www.linkedin.com/in/jane%252Ddoe')).toBe('linkedin.com/in/jane%2ddoe')
    })

    it.each(['J\u030Coe', 'j\u030Coe', '\u01F0oe', '%C7%B0oe', 'J%CC%8Coe'])(
      'gives one form for a letter whose capital has no composed form: %j', (id) => {
        expect(profileKey(`https://www.linkedin.com/in/${id}`)).toBe('linkedin.com/in/\u01F0oe')
      })

    it('removes a scheme and www. only at the start', () => {
      expect(profileKey('https://www.linkedin.com/in/www.jane-http://doe')).toBe('linkedin.com/in/www.jane-http://doe')
    })

    it('keeps different profiles apart', () => {
      expect(profileKey('https://www.linkedin.com/in/jane-doe-2')).not.toBe(profileKey('https://www.linkedin.com/in/jane-doe'))
      expect(profileKey('https://www.linkedin.com/company/jane-doe')).toBe('linkedin.com/company/jane-doe')
    })

    it.each(['', ' \t\r\n', 'https://', 'HTTP://', 'https://www.', '/', 'https:///', '?x=1', '#about', '%20'])(
      'gives null when nothing is left: %j', (address) => {
        expect(profileKey(address)).toBeNull()
      })
  })

  describe('nameKey', () => {
    it.each([
      ['as written', 'Ren\u00e9e van Roy'],
      ['case', 'REN\u00c9E Van ROY'],
      ['spaces around it', '  Ren\u00e9e van Roy\t'],
      ['inner spacing', 'Ren\u00e9e  van \t\n Roy'],
      ['no-break space', 'Ren\u00e9e\u00a0van Roy'],
      ['decomposed', 'Rene\u0301e van Roy'],
      ['decomposed upper case', 'RENE\u0301E VAN ROY'],
    ])('gives the same key whatever the %s', (_difference, name) => {
      expect(nameKey(name)).toBe('ren\u00e9e van roy')
    })

    it.each(['J\u030Coe', 'j\u030Coe', '\u01F0oe'])(
      'gives one key for a letter whose capital has no composed form: %j', (name) => {
        expect(nameKey(name)).toBe('\u01F0oe')
      })

    it('keeps accents and punctuation, so different names stay apart', () => {
      expect(nameKey('Renee van Roy')).toBe('renee van roy')
      expect(nameKey("Jane O'Doe, PhD")).toBe("jane o'doe, phd")
    })

    it('is empty for a blank name', () => {
      expect(nameKey(' \u00a0\t')).toBe('')
    })
  })

  describe('usableName', () => {
    it('trims the name and otherwise keeps it as written', () => {
      expect(usableName('  Jane  DOE \n')).toBe('Jane  DOE')
      expect(usableName('Rene\u0301e')).toBe('Rene\u0301e')
    })

    it.each([null, '', ' \t\u00a0'])('gives null for a blank name: %j', (name) => {
      expect(usableName(name)).toBeNull()
    })

    it.each(['LinkedIn Member', ' LinkedIn Member ', 'Linkedin member', 'LinkedIn\u00a0 Member'])(
      'gives null for a closed account: %j', (name) => {
        expect(usableName(name)).toBeNull()
      })

    it('keeps a name that only contains the closed account text', () => {
      expect(usableName('LinkedIn Member Services')).toBe('LinkedIn Member Services')
      expect(usableName('LinkedIn Member, Jane Doe')).toBe('LinkedIn Member, Jane Doe')
    })

    it('names a closed account as LinkedIn does', () => {
      expect(CLOSED_ACCOUNT).toBe('LinkedIn Member')
    })
  })
})
