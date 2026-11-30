import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 独立随机密钥，不复用登录、模型或钉钉密钥。上下文阻止把密文移到其他员工。 */
export class CredentialVault {
  private key: Buffer | undefined;
  constructor(private readonly path?: string) {}
  private getKey(create:boolean): Buffer {
    if(this.key) return this.key;
    if(this.path) {
      if(!existsSync(this.path)) {
        if(!create) throw new Error('邮箱加密密钥缺失');
        const dir=dirname(this.path); const newDir=!existsSync(dir); mkdirSync(dir,{recursive:true,mode:0o700});
        if(newDir) chmodSync(dir,0o700);
        try {writeFileSync(this.path,randomBytes(32),{flag:'wx',mode:0o600});}
        catch(e) {if(!existsSync(this.path)) throw e;}
      }
      this.key=readFileSync(this.path);
    } else this.key=randomBytes(32);
    if(this.key.length!==32) throw new Error('邮箱加密密钥无效');
    return this.key;
  }
  encrypt(value:string,context:string):string {
    const iv=randomBytes(12); const cipher=createCipheriv('aes-256-gcm',this.getKey(true),iv);
    cipher.setAAD(Buffer.from(context));
    const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
    return ['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),data.toString('base64url')].join('.');
  }
  decrypt(value:string,context:string):string {
    const [v,iv,tag,data]=value.split('.'); if(v!=='v1'||!iv||!tag||!data) throw new Error('邮箱密文无效');
    const decipher=createDecipheriv('aes-256-gcm',this.getKey(false),Buffer.from(iv,'base64url'));
    decipher.setAAD(Buffer.from(context)); decipher.setAuthTag(Buffer.from(tag,'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8');
  }
}
