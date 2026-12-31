package app.nikkisync.mobile.net;

import app.nikkisync.mobile.model.Models.*;
import java.util.*;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;

/** A complete small change window and one matching v1 summary page, or a full-list fallback. */
public final class LibraryDelta {
    private LibraryDelta(){}
    private static final int MAX_ASSETS=128;
    @FunctionalInterface public interface Source { AssetPage read(long after,int limit)throws Exception; }
    public record Patch(long baseRevision,int baseCount,long revision,List<AssetSummary> items,Set<String> touched,
                        Map<String,AssetSummary> live,List<AssetSummary> added,Set<String> removed){}

    static Patch load(LibraryPager.Snapshot base,Changes feed,Source source,BooleanSupplier current,
                      LibraryPager.ChangeSource changes,LibraryPager.Source gallery)throws Exception{
        // A full journal page may have an unread suffix, even when it repeats just one ID.
        if(source==null||feed.fullResyncRequired()||feed.libraryRevision()<=base.revision()
                ||feed.items().isEmpty()||feed.items().size()>=1000)return null;
        Map<String,Change> latest=new HashMap<>();
        long previous=base.revision();
        for(Change event:feed.items()){
            if(event.revision()<=previous||event.revision()>feed.libraryRevision()||event.assetId()==null
                    ||event.assetId().isBlank()||"__sync_account_scope__".equals(event.assetId())
                    ||!("asset.created".equals(event.type())||"asset.updated".equals(event.type())||"asset.deleted".equals(event.type())))return null;
            previous=event.revision();
            latest.put(event.assetId(),event);
            if(latest.size()>MAX_ASSETS)return null;
        }
        if(!current.getAsBoolean())throw new CancellationException();
        AssetPage page;
        try{
            // One extra slot exposes older servers that ignore afterRevision.
            page=source.read(base.revision(),latest.size()+1);
        }catch(SignedHttpClient.HttpStatusException e){
            if(e.status==400||e.status==404||e.status==422||e.status==501)return null;
            throw e;
        }
        if(!current.getAsBoolean())throw new CancellationException();
        if(page==null)return null;
        if(page.libraryRevision()!=feed.libraryRevision()){
            // The photos request may have crossed a sharing fence. Apply the
            // journal's detail-cache invalidation before replacing the snapshot.
            if(changes!=null)changes.read(base.revision());
            return null;
        }
        if(page.nextCursor()!=null||page.items()==null||page.items().size()!=latest.size())return null;
        Map<String,AssetSummary> changed=new HashMap<>();
        for(AssetSummary item:page.items()){
            if(item==null)return null;
            Change event=latest.get(item.assetId());
            if(event==null||item.revision()!=event.revision()
                    ||"deleted".equals(item.state())!="asset.deleted".equals(event.type())
                    ||changed.put(item.assetId(),item)!=null)return null;
        }
        Map<String,AssetSummary> unseen=new HashMap<>(changed);
        List<AssetSummary> merged=merge(base.items(),unseen);
        if(merged==null&&base.items().size()>MAX_ASSETS){
            // A newly shot photo may still be placed exactly in a mixed/undated
            // album. Require every surviving edit to appear in this short prefix.
            int limit=Math.min(MAX_ASSETS,Math.max(32,changed.size()+1));
            AssetPage prefix=gallery.read(null,limit);
            if(!current.getAsBoolean())throw new CancellationException();
            if(prefix.libraryRevision()!=feed.libraryRevision()){
                if(changes!=null)changes.read(base.revision());
                return null;
            }
            if(prefix.items().size()==limit&&prefix.nextCursor()!=null)
                merged=mergePrefix(base.items(),changed,prefix.items());
        }
        if(!current.getAsBoolean())throw new CancellationException();
        if(merged==null)return null;
        Set<String> removed=new HashSet<>();
        List<AssetSummary> added=new ArrayList<>();
        for(var edit:page.items()){
            if("deleted".equals(edit.state())){
                changed.remove(edit.assetId());
                if(!unseen.containsKey(edit.assetId()))removed.add(edit.assetId());
            }else if(unseen.containsKey(edit.assetId()))added.add(edit);
        }
        return new Patch(base.revision(),base.items().size(),feed.libraryRevision(),List.copyOf(merged),
                Set.copyOf(latest.keySet()),Map.copyOf(changed),List.copyOf(added),Set.copyOf(removed));
    }

    // SQLite BINARY compares UTF-8 in code point order. Do not parse dates in the phone's locale.
    private static int compare(AssetSummary left,AssetSummary right){
        int time=right.capturedAt().compareTo(left.capturedAt());
        if(time!=0)return time;
        String a=left.assetId(),b=right.assetId();
        int i=0;
        while(i<a.length()&&i<b.length()){
            int x=a.codePointAt(i),y=b.codePointAt(i);
            if(x!=y)return Integer.compare(x,y);
            i+=Character.charCount(x);
        }
        return Integer.compare(a.length(),b.length());
    }
    private static boolean dated(AssetSummary row){return row.capturedAt()!=null&&!row.capturedAt().isBlank();}

    private static List<AssetSummary> mergePrefix(List<AssetSummary> base,Map<String,AssetSummary> changed,List<AssetSummary> prefix){
        List<AssetSummary> result=new ArrayList<>(base.size()+changed.size());
        Set<String> seen=new HashSet<>();
        int old=0;
        for(AssetSummary row:prefix){
            if(!seen.add(row.assetId())||"deleted".equals(row.state()))return null;
            AssetSummary edit=changed.get(row.assetId());
            if(edit!=null){
                if("deleted".equals(edit.state())||edit.revision()!=row.revision())return null;
                result.add(edit);
            }else{
                while(old<base.size()&&changed.containsKey(base.get(old).assetId()))old++;
                if(old==base.size())return null;
                AssetSummary anchor=base.get(old++);
                if(!anchor.assetId().equals(row.assetId())||anchor.revision()!=row.revision())return null;
                result.add(anchor);
            }
        }
        for(AssetSummary edit:changed.values())
            if(!"deleted".equals(edit.state())&&!seen.contains(edit.assetId()))return null;
        for(;old<base.size();old++)if(!changed.containsKey(base.get(old).assetId()))result.add(base.get(old));
        return result.size()>prefix.size()?result:null;
    }

    private static List<AssetSummary> merge(List<AssetSummary> base,Map<String,AssetSummary> changed){
        List<AssetSummary> out=new ArrayList<>(base.size()+changed.size());
        List<AssetSummary> insert=new ArrayList<>();
        boolean ordered=true,needsPrefix=false;
        AssetSummary previous=null;
        for(AssetSummary old:base){
            AssetSummary replacement=changed.remove(old.assetId());
            if(replacement!=null){
                if("deleted".equals(replacement.state()))continue;
                // Complete the membership pass even when prefix verification is needed.
                if(!dated(replacement)){needsPrefix=true;continue;}
                if(!replacement.capturedAt().equals(old.capturedAt())){insert.add(replacement);continue;}
                old=replacement;
            }
            if(ordered&&(!dated(old)||(previous!=null&&compare(previous,old)>=0)))ordered=false;
            out.add(old);
            previous=old;
        }
        if(needsPrefix)return null;
        for(AssetSummary added:changed.values()){
            if("deleted".equals(added.state()))continue; // Created and removed while offline.
            if(!dated(added))return null;
            insert.add(added);
        }
        if(insert.isEmpty())return out;
        // v1 does not expose discovered_at, the desktop fallback for undated rows.
        if(!ordered)return null;
        insert.sort(LibraryDelta::compare);
        List<AssetSummary> result=new ArrayList<>(out.size()+insert.size());
        int i=0;
        for(AssetSummary row:out){
            while(i<insert.size()&&compare(insert.get(i),row)<0)result.add(insert.get(i++));
            result.add(row);
        }
        result.addAll(insert.subList(i,insert.size()));
        return result;
    }
}
